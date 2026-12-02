FROM debian@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN rm /etc/apt/sources.list.d/debian.sources \
    && printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261109T000000Z bookworm main\n' > /etc/apt/sources.list \
    && printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261109T000000Z bookworm-updates main\n' >> /etc/apt/sources.list \
    && printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261109T000000Z bookworm-security main\n' >> /etc/apt/sources.list \
    && apt-get -o APT::Update::Error-Mode=any update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bc binutils build-essential bzip2 ca-certificates cpio file git gzip libssl-dev patch perl python3 rsync tar unzip wget xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1000 builder \
    && install -d -o builder -g builder /build
WORKDIR /build
USER builder
