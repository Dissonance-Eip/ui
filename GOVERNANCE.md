# Governance

How decisions are made in this repository, for people outside the team. To make
a change, read [CONTRIBUTING.md](CONTRIBUTING.md).

## Maintainers

Dissonance is run by two maintainers:

- Luca Martinet ([@LucaMartinet7](https://github.com/LucaMartinet7))
- Noé Kurata ([@nkurata](https://github.com/nkurata))

Both maintainers share every role equally. Either of them can review outside
contributions, and both keep issues and releases moving.

## How a pull request gets merged

1. CI passes.
2. A maintainer other than the author approves it. A new push cancels an earlier
   approval. Administrators can bypass this, for emergencies only.
3. A maintainer merges it into `main`, the only long-lived branch.

## How a disagreement is settled

1. Discuss it in the issue or pull request first.
2. If it is still blocked, the maintainers write down the options and their
   costs.
3. The project's school supervisors decide. Dissonance is a student project
   (Epitech EIP). If no supervisor is available, nothing changes until both
   maintainers agree or a supervisor answers.

An urgent fix may go in before that if it is easy to undo. Urgent means that
`main` is broken or that users' files are at risk. The fix and its reason are
written down in the pull request or issue.

The decision is recorded in writing.

## What triggers a release

A maintainer pushes a version tag. CI then builds the installers for macOS,
Windows and Linux and publishes them on the
[releases page](https://github.com/Dissonance-Eip/ui/releases). A tag
such as `v1.2.0-rc.1` is a release candidate, for testers.

## Version rules

Versions follow [Semantic Versioning](https://semver.org): `MAJOR.MINOR.PATCH`.

| Bump  | What counts                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Major | A change that breaks your existing workflow or files, or the end of support for a platform.                                                     |
| Minor | A new feature you can see, a new supported platform, or a change in the protection that gives a different result for the same file and options. |
| Patch | A bug fix, a text or layout fix, or a dependency update with no visible change.                                                                 |

When the protection gives a different result, the release notes say so.

While the major number is 0, a minor release may change anything. The app reaches
`1.0.0` when all of these are true. No date is set.

- The interface between the app and the audio engine had no breaking change
  between the last two final engine releases.
- No open issue describes a bug that can lose or damage a user's audio.
- The macOS installers are signed and notarized.
- The full acceptance test plan passes on the release candidate.

## Start contributing

1. Pick an issue labelled
   [`good first issue`](https://github.com/Dissonance-Eip/ui/issues?q=is%3Aopen+label%3A%22good+first+issue%22),
   or open an issue to suggest something.
2. Follow the workflow in [CONTRIBUTING.md](CONTRIBUTING.md).

The audio engine is closed source, so contributions go to the app only. Report
security problems privately, as described under
[Security](CONTRIBUTING.md#security).
