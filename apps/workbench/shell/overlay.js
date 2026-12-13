'use strict';

const title = document.getElementById('overlay-title');
const list = document.getElementById('control-list');
const status = document.getElementById('trainer-status');
const notice = document.getElementById('overlay-notice');
let latest = null;
let deferred = null;
let received = 0;
document.getElementById('overlay-close').addEventListener('click', () => window.tweakloomOverlay.close());
// Auto-repeat publishes after every run; rebuilding the list would close an
// open interval menu, so rows wait until that menu loses focus.
list.addEventListener('focusout', () => {
  if (!deferred) return;
  const next = deferred;
  const at = received;
  deferred = null;
  setTimeout(() => { if (received === at) render(next, true); }, 0);
});

// Fixed guidance from the main process, e.g. exclusive full screen.
function showNotice(payload) {
  const text = typeof payload.notice === 'string' ? payload.notice : '';
  if (notice.textContent !== text) notice.textContent = text;
  notice.hidden = !text;
}

function render(payload, replay = false) {
  if (!replay) received++;
  const active = document.activeElement;
  if (active?.tagName === 'SELECT' && !active.disabled && list.contains(active)) {
    deferred = payload;
    title.textContent = payload.title;
    status.textContent = payload.trainerStatus;
    showNotice(payload);
    return;
  }
  deferred = null;
  latest = payload;
  title.textContent = payload.title;
  status.textContent = payload.trainerStatus;
  showNotice(payload);
  list.replaceChildren();
  if (!payload.controls.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No controls to show';
    list.append(empty);
    return;
  }
  for (const control of payload.controls) {
    const row = document.createElement('article');
    row.className = 'control';
    row.dataset.controlId = control.id;
    const name = document.createElement('span');
    name.className = 'control-name';
    name.textContent = control.name;
    const meta = document.createElement('span');
    meta.className = 'control-meta';
    if (control.favorite) {
      const favorite = document.createElement('span');
      favorite.className = 'favorite';
      favorite.id = `favorite-marker-${control.id}`;
      favorite.textContent = '★';
      favorite.setAttribute('aria-label', 'Favorite');
      meta.append(favorite);
    }
    if (control.shortcut) {
      const shortcut = document.createElement('kbd');
      shortcut.textContent = control.shortcut;
      meta.append(shortcut);
    }
    const toggle=document.createElement('button');
    toggle.type='button';toggle.disabled=!control.canSet;
    const unknown=control.type==='toggle' ? control.value!==0 && control.value!==1 : !Number.isFinite(control.value);
    toggle.textContent=control.status==='pending'?'Pending…':control.type==='button'?'Run':unknown?'Outcome unknown'
      :control.type==='toggle'?(control.value===1?'On':'Off'):String(control.value);
    toggle.setAttribute('aria-label',control.name+' · '+toggle.textContent);
    if(control.type==='toggle') {toggle.setAttribute('role','checkbox');toggle.setAttribute('aria-checked',unknown?'mixed':String(control.value===1));}
    toggle.addEventListener('click',async()=>{
      toggle.disabled=true;
      try {await window.tweakloomOverlay.setValue({controlId:control.id,value:control.type==='toggle' && control.value===1?0:1});}
      catch {
        if(latest===payload && toggle.isConnected) {
          toggle.disabled=!control.canSet;
          status.textContent='Control request failed. Check trainer status in Tweakloom.';
        }
      }
    });
    row.append(name, meta, toggle);
    if (control.type === 'button' && control.autoRepeat) row.append(repeatEditor(control, payload));
    list.append(row);
  }
}

const REPEAT_SECONDS = [1, 2, 5, 10, 30];
const OUTCOMES = { accepted: 'Last run accepted', rejected: 'Last run rejected', skipped: 'Last run skipped', ended: 'Trainer stopped' };

// Compact auto-repeat choice for one-shot controls; the main process runs it.
function repeatEditor(control, payload) {
  const repeat = control.autoRepeat;
  const holder = document.createElement('div');
  holder.className = 'control-repeat';
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Auto-repeat ' + control.name);
  for (const seconds of [null, ...REPEAT_SECONDS]) {
    const option = document.createElement('option');
    option.value = seconds === null ? '' : String(seconds);
    option.textContent = seconds === null ? 'Auto off' : 'Every ' + seconds + 's';
    select.append(option);
  }
  select.value = repeat.seconds === null ? '' : String(repeat.seconds);
  const state = document.createElement('span');
  state.className = 'repeat-state';
  state.dataset.state = repeat.state;
  if (repeat.lastOutcome) state.dataset.outcome = repeat.lastOutcome;
  state.textContent = repeat.state === 'running' ? 'Auto · ' + repeat.seconds + 's'
    : repeat.state === 'paused' ? 'Paused after repeated rejections'
    : repeat.state === 'waiting' ? 'Auto · waits for trainer' : '';
  if (repeat.lastOutcome) state.title = OUTCOMES[repeat.lastOutcome] || '';
  const save = async seconds => {
    select.disabled = true;
    try { await window.tweakloomOverlay.setAutoRepeat({ controlId: control.id, seconds }); }
    catch {
      if (latest === payload && select.isConnected) {
        select.disabled = false;
        select.value = repeat.seconds === null ? '' : String(repeat.seconds);
        status.textContent = 'Auto-repeat could not be saved. Check Tweakloom.';
      }
    }
  };
  select.addEventListener('change', () => void save(select.value === '' ? null : Number(select.value)));
  holder.append(select, state);
  if (repeat.state === 'paused') {
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.className = 'repeat-resume';
    resume.textContent = 'Resume';
    resume.setAttribute('aria-label', 'Resume auto-repeat ' + control.name);
    resume.addEventListener('click', () => { resume.disabled = true; void save(repeat.seconds); });
    holder.append(resume);
  }
  return holder;
}

window.tweakloomOverlay.onData(payload => render(payload));
