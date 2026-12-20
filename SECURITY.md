# Security Policy

## Supported versions

Only the [latest release](https://github.com/tinted979/better-dgg/releases/latest) receives fixes. Tampermonkey updates installed copies automatically, so fixes are shipped as a new release.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report it privately through [GitHub's private vulnerability reporting](https://github.com/tinted979/better-dgg/security/advisories/new) instead. Include:

- what the problem is and what an attacker could do with it,
- steps to reproduce (a chat message, URL or page that triggers it),
- the script version (shown in the Tampermonkey dashboard) and your browser.

You should get a reply within a week. Once a fix is released, the advisory will be published with credit to you unless you'd rather stay anonymous.

## Scope

In scope: the userscript in this repository, e.g. injecting script or HTML through chat messages it renders, leaking data across origins through its `GM_xmlhttpRequest` calls, or its release and update pipeline.

Out of scope: vulnerabilities in destiny.gg itself, Kick, or your userscript manager. Please report those to their maintainers.
