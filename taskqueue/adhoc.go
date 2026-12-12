// Package taskqueue provides error types and utilities for the task queue system.
package taskqueue

import "fmt"

// ErrFetchStaleWorktree is returned when a git fetch fails due to a stale
// worktree that needs repair. It captures the attempt count, number of
// worktrees inspected, whether the error is repairable, and the underlying
// error that caused the fetch to fail.
type ErrFetchStaleWorktree struct {
	Repairable bool
	Attempt    int
	Worktrees  int
	Underlying error
}

// Error returns a formatted string describing the fetch failure, including
// the attempt number, worktree count, repairability status, and underlying
// error message.
func (e *ErrFetchStaleWorktree) Error() string {
	return fmt.Sprintf(
		"fetch failed: attempt %d, worktrees: %d, repairable: %v: %s",
		e.Attempt,
		e.Worktrees,
		e.Repairable,
		e.Underlying,
	)
}
