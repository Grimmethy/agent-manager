# Rust guide for local models

This guide covers Rust habits for agents working in a Cargo repository. Follow it when the repo has a `Cargo.toml` at its root.

## Cargo commands

- `cargo check` is the fastest feedback loop. Run it before `cargo test`.
- `cargo build` compiles the crate and its dependencies.
- `cargo test` runs unit, integration, and doc tests. Run one test with `cargo test <name>`.
- `cargo clippy --all-targets -- -D warnings` treats lints as errors across tests, benches, and examples.
- `cargo fmt --check` reports formatting drift without changing files. Use `cargo fmt` to apply it.

Read compiler errors from the top. The first error usually causes the ones below it.

## Common patterns

- Propagate errors with `?` in functions that return `Result<T, E>`. Do not call `unwrap()` on values that can fail at runtime.
- Use `Option` combinators (`map`, `and_then`, `unwrap_or`, `ok_or`) instead of nested `match` when the logic is short.
- Borrow instead of cloning. Pass `&T` or `&mut T` unless the callee must own the value.
- At API boundaries, accept `&str` rather than `String`, and return `String` only when the caller needs ownership.
- Prefer `&[T]` over `&Vec<T>` in function parameters.
- Derive `Debug`, `Clone`, or `PartialEq` only when the code uses them.
- Use `if let` or `let else` for a single match arm instead of a full `match`.

## Clippy tips

- Fix the lint rather than adding `#[allow(...)]`.
- When an `allow` is truly required, name the lint and add a comment explaining why.
- Review the diff of `cargo clippy --fix` before keeping it. It can change behavior in rare cases.
- Common lints to fix first: `needless_return`, `redundant_clone`, `manual_map`.

## Editing rules for agents

- Keep edits small. Change one module or function per step, then run `cargo check`.
- Do not change `Cargo.lock` unless the task requires a dependency change.
- Do not add a dependency for something the standard library already provides.
- Match the existing module layout and naming. Read neighboring files before creating new ones.
- Run `cargo test` for the module you changed before the full suite.

## When tests fail

- Read the assertion message and the failing test name first.
- Run one failing test with `cargo test <name> -- --nocapture` to see printed output.
- Do not weaken or delete a test unless the task asks for that change.

## Shell and tooling

- Commands run in the repo root. Use relative paths.
- A full build can exceed the 30-second sandbox limit, so prefer `cargo check` or a single test.
- Use `cargo fmt` for formatting. Do not hand-format code.

## Done means

- `cargo check` passes.
- `cargo clippy --all-targets -- -D warnings` passes for the code you changed.
- `cargo fmt --check` passes.
- The targeted test for your change passes.
