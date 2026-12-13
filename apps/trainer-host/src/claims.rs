//! Which owner-local mod's write is in effect at each memory range.
//!
//! Several Lua trainers can run against one game process. Every
//! mod keeps its own broker journal, so stopping one mod must undo only that
//! mod's change. When two mods write the same range, a plain journal per mod
//! is not enough: the second mod's journaled original is the first mod's
//! value. This ledger keeps one stack per identical range (same address, width
//! and location kind), bottom first:
//!
//! - an applied write pushes the writer on top (or moves it there);
//! - stopping the top mod restores normally: its original is the value of the
//!   entry below it;
//! - stopping a lower mod writes nothing: the entry directly above inherits
//!   its original, so whoever restores last puts back the true original.
//!
//! Ranges that overlap without being identical are reported as conflicts but
//! not stacked; their journals restore by compare-and-swap alone.
//!
//! The ledger stores no values. Originals live in the brokers; the host reads
//! and moves them as the returned instructions say.

use crate::locations::LocationKind;

/// One mod's binding, the unit a broker journals.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claim {
    pub owner: String,
    pub binding: String,
}

impl Claim {
    pub fn new(owner: &str, binding: &str) -> Self {
        Self {
            owner: owner.to_owned(),
            binding: binding.to_owned(),
        }
    }
}

/// Where a binding resolved when it was written.
#[derive(Clone, Debug, PartialEq)]
pub struct Range {
    pub address: u64,
    pub width: usize,
    pub kind: LocationKind,
}

impl Range {
    fn end(&self) -> u64 {
        self.address.saturating_add(self.width as u64)
    }

    pub fn overlaps(&self, other: &Self) -> bool {
        self.address < other.end() && other.address < self.end()
    }

    pub fn identical(&self, other: &Self) -> bool {
        self.address == other.address && self.width == other.width && self.kind == other.kind
    }
}

/// An instruction for the brokers after an applied write.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Rebase {
    /// `heir`'s journaled original becomes `from`'s journaled original.
    Inherit { heir: Claim, from: Claim },
    /// `claim`'s journaled original becomes the value memory held just before
    /// this write: the value of the entry it now sits on.
    Reset { claim: Claim },
}

/// A stopping mod's binding below another write: `from` drops its
/// obligation without writing and `heir` inherits its original.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Handover {
    pub from: Claim,
    pub heir: Claim,
}

#[derive(Debug)]
struct Entry {
    claim: Claim,
    /// The owner's control whose action last wrote here, when known.
    control: Option<String>,
}

#[derive(Debug)]
struct Stack {
    range: Range,
    /// Bottom first.
    entries: Vec<Entry>,
}

/// A stack overlapping a queried range, top entry first.
#[derive(Clone, Debug, PartialEq)]
pub struct Overlap {
    pub identical: bool,
    pub entries: Vec<(Claim, Option<String>)>,
}

#[derive(Debug, Default)]
pub struct Ledger {
    stacks: Vec<Stack>,
}

impl Ledger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.stacks.is_empty()
    }

    fn position(&self, claim: &Claim) -> Option<(usize, usize)> {
        self.stacks.iter().enumerate().find_map(|(stack, entry)| {
            entry
                .entries
                .iter()
                .position(|candidate| candidate.claim == *claim)
                .map(|index| (stack, index))
        })
    }

    /// Every stack whose range overlaps `range`, each listed top first.
    pub fn overlapping(&self, range: &Range) -> Vec<Overlap> {
        self.stacks
            .iter()
            .filter(|stack| stack.range.overlaps(range))
            .map(|stack| Overlap {
                identical: stack.range.identical(range),
                entries: stack
                    .entries
                    .iter()
                    .rev()
                    .map(|entry| (entry.claim.clone(), entry.control.clone()))
                    .collect(),
            })
            .collect()
    }

    /// Removes an entry. When it was below another entry, that entry inherits
    /// its original; when it shared the stack at all, the caller's original is
    /// stale for wherever the binding writes next.
    fn detach(&mut self, stack: usize, index: usize, rebases: &mut Vec<Rebase>) -> bool {
        let shared = self.stacks[stack].entries.len() > 1;
        if let Some(above) = self.stacks[stack].entries.get(index + 1) {
            rebases.push(Rebase::Inherit {
                heir: above.claim.clone(),
                from: self.stacks[stack].entries[index].claim.clone(),
            });
        }
        self.stacks[stack].entries.remove(index);
        if self.stacks[stack].entries.is_empty() {
            self.stacks.remove(stack);
        }
        shared
    }

    /// Records an applied write of `claim` at `range` by `control`. The host
    /// applies the returned instructions in order, reading each `from`
    /// original before changing it.
    pub fn applied(&mut self, claim: &Claim, range: &Range, control: Option<&str>) -> Vec<Rebase> {
        let mut rebases = Vec::new();
        let control = control.map(str::to_owned);
        let mut stale = false;
        if let Some((stack, index)) = self.position(claim) {
            if self.stacks[stack].range.identical(range) {
                let top = self.stacks[stack].entries.len() - 1;
                if index == top {
                    self.stacks[stack].entries[index].control = control;
                    return rebases;
                }
                // A lower write again on top: the entry above takes over its
                // original, and its own original is now the value it covered.
                rebases.push(Rebase::Inherit {
                    heir: self.stacks[stack].entries[index + 1].claim.clone(),
                    from: claim.clone(),
                });
                rebases.push(Rebase::Reset {
                    claim: claim.clone(),
                });
                self.stacks[stack].entries.remove(index);
                self.stacks[stack].entries.push(Entry {
                    claim: claim.clone(),
                    control,
                });
                return rebases;
            }
            // The binding resolves somewhere else now (a pointer chain moved).
            stale = self.detach(stack, index, &mut rebases);
        }
        let entry = Entry {
            claim: claim.clone(),
            control,
        };
        match self
            .stacks
            .iter_mut()
            .find(|stack| stack.range.identical(range))
        {
            Some(stack) => {
                stack.entries.push(entry);
                stale = true;
            }
            None => self.stacks.push(Stack {
                range: range.clone(),
                entries: vec![entry],
            }),
        }
        if stale {
            rebases.push(Rebase::Reset {
                claim: claim.clone(),
            });
        }
        rebases
    }

    /// `owner` stops. Its entries leave every stack. Each one below another
    /// entry hands its original to the entry directly above, bottom first, so
    /// a chain of handovers carries the true original to the top. A top entry
    /// hands nothing: its normal restore puts back the value below it.
    pub fn release(&mut self, owner: &str) -> Vec<Handover> {
        let mut handovers = Vec::new();
        for stack in &mut self.stacks {
            let count = stack.entries.len();
            for index in 0..count.saturating_sub(1) {
                if stack.entries[index].claim.owner == owner {
                    handovers.push(Handover {
                        from: stack.entries[index].claim.clone(),
                        heir: stack.entries[index + 1].claim.clone(),
                    });
                }
            }
            stack.entries.retain(|entry| entry.claim.owner != owner);
        }
        self.stacks.retain(|stack| !stack.entries.is_empty());
        handovers
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::locations::ValueType;

    fn range(address: u64, width: usize) -> Range {
        Range {
            address,
            width,
            kind: LocationKind::Value(ValueType::I32),
        }
    }

    fn claim(owner: &str) -> Claim {
        Claim::new(owner, "health")
    }

    fn top_first(ledger: &Ledger, at: &Range) -> Vec<String> {
        ledger
            .overlapping(at)
            .into_iter()
            .flat_map(|overlap| overlap.entries.into_iter().map(|(claim, _)| claim.owner))
            .collect()
    }

    #[test]
    fn writes_stack_and_a_lower_stop_hands_its_original_up() {
        let mut ledger = Ledger::new();
        let at = range(0x1000, 4);
        assert!(ledger.applied(&claim("a"), &at, Some("godmode")).is_empty());
        // Its original is the value it covered (already so for a first write).
        assert_eq!(
            ledger.applied(&claim("b"), &at, None),
            [Rebase::Reset { claim: claim("b") }]
        );
        assert_eq!(top_first(&ledger, &at), ["b", "a"]);
        assert_eq!(
            ledger.overlapping(&at)[0].entries[1].1.as_deref(),
            Some("godmode")
        );
        assert_eq!(
            ledger.release("a"),
            [Handover {
                from: claim("a"),
                heir: claim("b")
            }]
        );
        assert_eq!(top_first(&ledger, &at), ["b"]);
        assert!(ledger.release("b").is_empty());
        assert!(ledger.is_empty());
    }

    #[test]
    fn a_top_stop_hands_nothing() {
        let mut ledger = Ledger::new();
        let at = range(0x1000, 4);
        ledger.applied(&claim("a"), &at, None);
        ledger.applied(&claim("b"), &at, None);
        assert!(ledger.release("b").is_empty());
        assert_eq!(top_first(&ledger, &at), ["a"]);
    }

    #[test]
    fn a_lower_write_moves_on_top_and_rebases_both() {
        let mut ledger = Ledger::new();
        let at = range(0x1000, 4);
        ledger.applied(&claim("a"), &at, None);
        ledger.applied(&claim("b"), &at, None);
        assert_eq!(
            ledger.applied(&claim("a"), &at, None),
            [
                Rebase::Inherit {
                    heir: claim("b"),
                    from: claim("a")
                },
                Rebase::Reset { claim: claim("a") },
            ]
        );
        assert_eq!(top_first(&ledger, &at), ["a", "b"]);
        // Writing again while on top changes nothing.
        assert!(ledger.applied(&claim("a"), &at, None).is_empty());
    }

    #[test]
    fn handovers_chain_bottom_first_through_one_owner() {
        let mut ledger = Ledger::new();
        let at = range(0x1000, 4);
        let first = Claim::new("a", "one");
        let second = Claim::new("a", "two");
        ledger.applied(&first, &at, None);
        ledger.applied(&claim("b"), &at, None);
        ledger.applied(&second, &at, None);
        assert_eq!(
            ledger.release("a"),
            [Handover {
                from: first,
                heir: claim("b")
            }]
        );
        assert_eq!(top_first(&ledger, &at), ["b"]);
    }

    #[test]
    fn partial_overlaps_are_visible_but_never_stacked() {
        let mut ledger = Ledger::new();
        ledger.applied(&claim("a"), &range(0x1000, 4), None);
        let narrow = range(0x1002, 1);
        let overlaps = ledger.overlapping(&narrow);
        assert_eq!(overlaps.len(), 1);
        assert!(!overlaps[0].identical);
        assert!(ledger.applied(&claim("b"), &narrow, None).is_empty());
        assert_eq!(ledger.overlapping(&range(0x1000, 4)).len(), 2);
        assert!(ledger.overlapping(&range(0x1004, 4)).is_empty());
        let other_kind = Range {
            kind: LocationKind::Value(ValueType::F32),
            ..range(0x1000, 4)
        };
        assert!(!ledger.overlapping(&other_kind)[0].identical);
    }

    #[test]
    fn a_moved_binding_leaves_its_old_stack_and_resets_where_shared() {
        let mut ledger = Ledger::new();
        let old = range(0x1000, 4);
        let new = range(0x2000, 4);
        ledger.applied(&claim("a"), &old, None);
        ledger.applied(&claim("b"), &old, None);
        assert_eq!(
            ledger.applied(&claim("a"), &new, None),
            [
                Rebase::Inherit {
                    heir: claim("b"),
                    from: claim("a")
                },
                Rebase::Reset { claim: claim("a") },
            ]
        );
        assert_eq!(top_first(&ledger, &old), ["b"]);
        assert_eq!(top_first(&ledger, &new), ["a"]);
        // Alone, a move keeps the single-mod journal exactly as it was.
        let mut alone = Ledger::new();
        alone.applied(&claim("a"), &old, None);
        assert!(alone.applied(&claim("a"), &new, None).is_empty());
    }
}
