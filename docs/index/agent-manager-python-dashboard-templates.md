# agent-manager: python/dashboard/templates/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## queue

- `python/dashboard/templates/queue.html` -- A placeholder HTML template snippet that creates an empty container div for a project filter on the queue page.
- `python/dashboard/templates/queue_row.html` -- A reusable HTML template that renders one row of a queue dashboard, showing a work item's title, state, project badge, and dependencies.

## other

- `python/dashboard/templates/concerns.html` -- A web page titled "Profession Concerns" that lets users view, file, and act on concerns filtered by role, with a learned-rules section and a link to finished features.
- `python/dashboard/templates/failures.html` -- The file is an HTML template for a failures dashboard that groups failures by cause or by drafting model, shows a no-response findings section, and has filter forms for date ranges.
- `python/dashboard/templates/index.html` -- The file is an HTML dashboard page titled "agent-manager dashboard" containing embedded CSS styles with theme colors, scrollbar, form control, and layout rules.
- `python/dashboard/templates/post_op.html` -- A Jinja2 HTML template titled "Finished features" that renders cards listing each feature's pieces, tries, stalls, tokens per model, and answers.
- `python/dashboard/templates/questions.html` -- A single HTML page titled "Waiting questions" that renders a dark-themed, mobile-friendly list of questions with send, pass, and answer controls, loading data from /api/questions.
- `python/dashboard/templates/schedule.html` -- A single-page mobile-friendly dashboard that fetches '/api/schedule' and displays scheduled jobs, their run status and errors, and remaining polls.
- `python/dashboard/templates/wikilink_card.html` -- A dark-themed HTML page titled "Wiki links" that loads wiki link check results into a single-column card, with Refresh and Approve/Change controls for link batches.
<!-- wiki-index:end -->
