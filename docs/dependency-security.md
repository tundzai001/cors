# Dependency security

The backend and receiver agent use separate Python 3.12 dependency environments:

- `cors_dashboard/backend/requirements.txt`
- `geodetic/requirements.txt`

`.github/workflows/security.yml` resolves and audits both complete dependency
graphs on pushes to main, pull requests and manual runs. Any known vulnerability
or resolution failure fails its audit job. The npm lockfile audit and the
SonarCloud job run independently, so an audit failure does not prevent source
analysis. SonarCloud resolves transitive Python dependencies with the same
runtime. Action versions are pinned to immutable revisions.

## SonarCloud setup

1. Store an analysis token in the repository Actions secret `SONAR_TOKEN`.
2. In SonarCloud project `tundzai001-oss_cors`, open **Administration > Analysis Method**
   and disable **Automatic Analysis** before using CI-based analysis.
3. Run **Dependency security and SonarCloud** in GitHub Actions.

Fork pull requests can run the dependency audit, but do not receive the SonarCloud
secret. A missing token fails the scan with an explicit setup message.

CORS is analyzed in the free OSS organization `tundzai001-oss`, where custom
quality profiles are available. This repository's security workflow analyzes
only CORS. The old Sonar project retains its analysis history.

### Repository-wide analysis

Pushes to main, same-repository pull requests and manual runs all use the same
repository-wide scope. The scanner starts at the repository root; backend,
dashboard, agent, firmware, tools, and supported configuration files are in
scope. SonarCloud's repository-wide mode statically analyzes test code too.
Only test paths and standalone self-tests are excluded from the coverage
denominator, not from static analysis. The two generated SQL data dumps
listed in `.sonarcloud.properties` are excluded from static analysis.
SCM-ignored build files are not analyzed and SonarCloud can skip binary assets,
generated bundles or unsupported file types.

The firmware build produces the compilation database. CI verifies that every
tracked C/C++ translation unit under `geodetic/esp32/src` appears in it. SonarCloud
does not analyze C/C++ tests as test sources, and the standalone third-party
`geodetic/rtcm3.c` is not part of the build: its `rtklib.h` is not in this checkout.
Runtime coverage still comes from the existing test suites, not from static
analysis of every file. Quality Gate and existing documented rule exceptions
are unchanged.

### Self-test artifacts

Run the self-tests without arguments for the usual assertions. The five HTML
preview scripts accept `--preview` and emit HTML to stdout; the GNSS RF
self-test accepts `--fixtures` and emits both synthetic fixtures as JSON.
Redirect stdout in the shell if you want a file. The map-search self-test checks
the repository source by default or the fixed dashboard bundle with `--dist`.
These scripts no longer accept input or output file paths.

## Updating dependencies

Update the pinned versions, resolve both complete dependency graphs, run
`pip-audit --strict -r <requirements file>` in Python 3.12, then run the affected
backend/agent tests before pushing. Do not suppress advisories to obtain a clean
scan. Remove unused packages only after checking source imports.

Backend JWT signing uses PyJWT with the existing explicit HS256 algorithm and
secret. Compatibility tests verify existing python-jose session tokens, session
claims, expiry and rejection of incorrect keys or algorithms. The migration
requires no token or session data rewrite. Unused desktop UI dependencies and the
unused asyncio backport are no longer installed with the services.

## Redis server advisory mapped to the Python client

SonarCloud may attach CVE-2021-31294 to the PyPI dependency `redis==5.2.1`.
This package is redis-py, the Python client (`import redis.asyncio`). It does
not contain the Redis server or its primary/replica replication implementation.
The CVE describes a Redis **server** assertion triggered by a replica sending a
SET command, fixed in the server source in 2021. It is not a redis-py advisory.

For this exact PyPI finding, record a **Safe** review with that component mismatch
and the upstream reference: https://www.cve.org/CVERecord?id=CVE-2021-31294.
This review does not verify or change the Redis server deployed separately; its
version and server advisories must be assessed independently. Do not disable the
rule or broadly exclude Redis from dependency scanning.
