# agent-manager: python/dashboard/templates/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## queue

- `python/dashboard/templates/queue.html` -- A placeholder HTML template snippet that creates an empty container div for a project filter on the queue page.
- `python/dashboard/templates/queue_row.html` -- A reusable HTML template that renders one row of a queue dashboard, showing a work item's title, state, project badge, and dependencies.

## other

- `python/dashboard/templates/concerns.html` -- A dark-themed mobile-friendly HTML dashboard page for filing, viewing, and triaging "profession concerns" by role, with inline JavaScript that loads and updates them through a JSON API.
- `python/dashboard/templates/failures.html` -- The file is an HTML template for a failures dashboard that groups failures by cause or by drafting model, shows a no-response findings section, and has filter forms for date ranges.
- `python/dashboard/templates/index.html` -- The file is an HTML dashboard page titled "agent-manager dashboard" whose embedded stylesheet defines a dark color theme, scrollbar styling, and form-control and layout rules.
- `python/dashboard/templates/questions.html` -- HTML page with a script that loads questions from /api/questions, displays them as cards, and posts owner actions.
- `python/dashboard/templates/schedule.html` -- A single-page mobile-friendly dashboard that fetches '/api/schedule' and displays scheduled jobs, their run status and errors, and remaining polls.
- `python/dashboard/templates/wikilink_card.html` -- A mobile-friendly dark-themed dashboard page that shows wiki link health (dangling, ambiguous, and broken links, plus codebase map status) and lets you approve or change link batches.
<!-- wiki-index:end -->
