/// A minimal Rust fixture for acceptance testing of the Rust handling feature.
/// This function is intentionally simple to verify cargo test/clippy/fmt gates.

/// Adds two integers together.
///
/// # Examples
///
/// ```
/// use rust_fixture::add;
/// assert_eq!(add(2, 3), 5);
/// ```
pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_add() {
        assert_eq!(add(2, 3), 5);
        assert_eq!(add(-1, 1), 0);
        assert_eq!(add(0, 0), 0);
    }
}
