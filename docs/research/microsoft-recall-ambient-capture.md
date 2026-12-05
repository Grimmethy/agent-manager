# Microsoft Recall: Ambient Screen-Capture Backlash

## Summary

Microsoft Recall (Windows 11, announced May 2024) took periodic full-screen snapshots to build a searchable local index -- a single-user, on-device feature, not a multi-tenant SaaS product. It still triggered massive public backlash over capturing passwords, banking data, and confidential files ambiently, forcing Microsoft to make it opt-in-only, add sensitive-data filtering, and require re-authentication (Windows Hello) before viewing captured data, delaying release by ~6 months.

## The Privacy Principle

Directly relevant: agent-manager's dashboard is also single-operator/local, and the concept's own description assumes 'local, single-operator' removes privacy concern -- Recall is a real, concrete counter-example proving ambient full-context capture remains objectionable even without a multi-tenant angle, specifically because of what MIGHT be on screen (a task's implementResponse could embed API keys, file contents, secrets) at the moment of capture, not who else could see it.

## Implications

The Microsoft Recall precedent establishes that **privacy concerns about ambient capture are independent of deployment model**. Even in a purely local, single-user context:

1. **Content matters more than audience**: Users object to capturing sensitive data (passwords, banking info, confidential documents) regardless of whether the data leaves their device.

2. **Proactive filtering is essential**: Microsoft's response (opt-in, sensitive-data filtering, re-authentication) confirms that passive capture without content awareness is unacceptable.

3. **Application to agent-manager**: Any ambient indexing, logging, or capture of task context must:
   - Detect sensitive content (API keys, tokens, passwords, file contents with secrets)
   - Redact or exclude such content before storage
   - Never assume "local-only" eliminates privacy obligations

4. **Design principle**: The privacy principle from Recall applies to ALL ambient capture systems, not just multi-tenant ones. The objection is about the content being captured, not who might access it.

## Sources

- Microsoft Recall announcement and backlash coverage (2024-05)
- Windows 11 Recall feature documentation
- Privacy advocacy group responses to Recall
