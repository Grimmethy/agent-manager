# rust-fixture

A minimal Rust fixture for acceptance testing of the Rust handling feature in agent-manager.

## Purpose

This fixture is used to verify that agent-manager correctly handles Rust repositories, including:
- Task generation for Rust projects
- Gate execution (cargo test, clippy, fmt)
- Branch application and merge workflows

## Usage

```bash
# Run tests
cargo test

# Run clippy
cargo clippy

# Format code
cargo fmt
```

## Structure

- `Cargo.toml` - Rust package manifest
- `src/lib.rs` - Library code with a simple `add` function
- `README.md` - This file
