# Security

If you find a security problem in FashionTube, write to **hello@fashiontube.org**. Please do not open a public issue for it.

This covers the site at fashiontube.org, its accounts, the agent access (`/mcp` and `/api/v1`) and the code in this repository.

In the mail, say what you found, where (a URL, a route or a file), how to reproduce it and what someone could do with it. The maintainers read every report sent to that address.

Two requests while you look:

- Do not load-test or scan fashiontube.org. Its database has little headroom, and heavy traffic takes the site down for everyone. Run the code locally instead (`README.md`, "Run your own copy"); the local site makes no paid calls and touches no real data.
- Do not open, change or keep other people's data. If you reach any by accident, stop and tell us.

A wrong label, a channel that should not be listed or an ordinary bug is not a security problem: use the "Report a problem" issue form for those.
