# SimpleExpress Examples

An example library of applications built with [SimpleExpress](https://www.npmjs.com/package/simpleexpress). Each example is a standalone project in its own folder.

## Examples

- [petshop](petshop/README.md) — a Swagger Petstore 3 API with OpenAPI validation, JSON/XML support, auth, and file-based storage
- [priorAuth](priorAuth/README.md) — a FHIR R4 prior-authorization API (Da Vinci PAS) with strict JWT identity verification, HIPAA-aligned safeguards, and encrypted file-based storage
- [shiptrack](shiptrack/README.md) — a parcel-tracking JSON API with a carrier-scan state machine, public JSON/HTML lookups, webhook delivery with retry, and file-based storage

Every example is self-contained: `npm install` and run it from its own folder. See each example's README for details.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the ground rules, quality gates,
and commit conventions. This project is [MIT licensed](LICENSE).