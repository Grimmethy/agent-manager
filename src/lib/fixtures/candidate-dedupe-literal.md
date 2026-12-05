# Candidates

### AC-30 · Retry backoff helper
Strength: Strong
Files: src/c.js
Symbol: handleRetry
Snippet:
```
const delay = backoff(attempt);
```

Problem:
Retry delay is computed inline.
