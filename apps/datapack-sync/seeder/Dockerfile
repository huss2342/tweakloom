FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install --no-install-recommends -y python3-libtorrent python3-cryptography \
    && rm -rf /var/lib/apt/lists/*
COPY seed.py /seed.py
USER 65532:65532
ENTRYPOINT ["/usr/bin/python3","-I","-B","-u","/seed.py"]
