# agent-manager: python/dashboard/static/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## failures

- `python/dashboard/static/failures-no-response.js` -- JavaScript module that builds HTML list rows for the no-response failures section, escaping values and allowing only http(s) and site-relative links.
- `python/dashboard/static/failures-no-response.test.js` -- The file is a Node.js test suite that checks buildNoResponseRows from failures-no-response.js for row counts, empty inputs, merged/open labels, absence of interactive elements, HTML escaping of script tags, and rejection of javascript: links.

## other

- `python/dashboard/static/atomizer.html` -- A dashboard page that displays the task atomizer's attempt history per stage, showing each attempt's rung, result, reasoning, score, and any reference cases.
<!-- wiki-index:end -->
