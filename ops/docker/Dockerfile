FROM rust:1.95-alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY --from=builder /src/target/release/sprobe /usr/local/bin/sprobe
ENTRYPOINT ["/usr/local/bin/sprobe"]
CMD ["--config", "/etc/sprobe/sprobe.toml"]
