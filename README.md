# buyer-agent

An AI buyer agent for NSW residential property. It works for the buyer: it builds a sourced dossier on a property, learns what the buyer needs, assesses fit, estimates value, reviews the contract, and carries the buyer through enquiry, inspection, qualification and an offer.

The first milestone is a private demo on two Unreserved Real Estate listings.

- Design: [docs/design/design-demo-unreserved-20261218.md](docs/design/design-demo-unreserved-20261218.md)
- Listings and personas: [docs/design/demo-personas-20261218.md](docs/design/demo-personas-20261218.md)
- Work-package briefs: [docs/briefs/](docs/briefs/)

## Data rules

- Every fact carries its source, capture date and method. Unknown is stored as unknown, never guessed.
- Captured pages (`captures/`), the database and raw data (`data/`) and the browser profile (`.profile/`) are private and are never committed.
- Contracts and other documents with personal data stay outside the repo and are redacted before use.
