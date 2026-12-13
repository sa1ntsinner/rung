# Security

Only the latest release receives security fixes.

If you use 0.3.5 or earlier, update before opening an unfamiliar workspace.
See the [0.3.6 security fixes](CHANGELOG.md#036--2026-12-05).

Report vulnerabilities privately to [rungprojectplc@gmail.com](mailto:rungprojectplc@gmail.com).
If private reporting is enabled on GitHub, you can also
[report there](https://github.com/sa1ntsinner/rung/security/advisories/new).
Include the rung version, platform, affected command or editor, and what
happened. Use a small fixture you can share and remove credentials and
production project details.

rung reads and writes files in your workspace. It accesses TIA Portal through Openness and contacts the PLC only when you connect. rung collects no telemetry.
