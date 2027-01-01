# PAS v2.2.1 conformance matrix — priorAuth example

Audit of the `priorAuth/` example against the HL7 Da Vinci Prior Authorization
Support (PAS) IG v2.2.1, rule by rule.

**IG source pinned:** HL7/davinci-pas `master` (the v2.2.1 continuous build,
package date 2026-10-09), pages `specification.md` (§spec-1..73),
`conformance.md` (§conf-1..16), `additionalinfo.md` (§ainfo-1..7); profile
ground truth from the IG package's StructureDefinitions and example bundles
(`https://build.fhir.org/ig/HL7/davinci-pas/package.tgz`).

**Audit date:** 2026-12-30. Baseline: HEAD d55761b, 202/202 tests green.

**Legend:** ✅ implemented · 🔧 implemented, completion tracked in a milestone ·
🛠️ gap, fixed in the named milestone · 📄 documented deviation (deliberate,
out of example scope) · ➖ not applicable (client-side rule or note).

## Phase 0 decision record — validation library spike

`@records-fhir/validator@0.17.1` was spiked offline against vendored
`hl7.fhir.r4.core#4.0.1` + the PAS IG package:

- Works fully offline (`createFilesystemProfileSource({packageDirs})`),
  enforces real PAS profile cardinality, IG example bundles validate clean.
- **Rejected as a runtime dependency:** requires Node ≥22 (example supports
  Node ≥20, CI has a Node 20 leg); 74 MB node_modules; `npm audit` shows
  1 HIGH (tar, no fix available) + 4 moderates and the README mandates extra
  security overrides; full terminology validation needs 13 more vendored
  packages; pre-1.0 breaking changes.
- **Kept the hand-rolled validator** and used the spike's ground truth (exact
  min cardinalities, extension URLs, value types — verified against the
  StructureDefinitions) to encode the §spec-23 requirements by hand.
- Consequence (documented deviation): no runtime terminology/binding
  validation (X12 value sets are not expandable offline anyway) and no US Core
  profile validation (§spec-1/19).

## Rule matrix

### specification.md — submission, response, errors, inquiry, subscriptions, updates

| Rule | Requirement (abridged) | Verdict | Evidence / deviation |
| --- | --- | --- | --- |
| spec-1 | US Core profiles for supplementary info (SHALL) | 📄 | Attachments accepted, not US Core-profiled; vendoring US Core rejected in the spike. README deviations. |
| spec-2 | Other relevant profiles (SHOULD) | ➖ | Open-ended; not applicable to the example. |
| spec-3 | CRD/DTR compliance (SHOULD) | 📄 | FAM models questionnaire TRNs (TRN-keyed Questionnaire stand-in) without a full DTR service; CommunicationRequest mapping documented, not implemented. |
| spec-4 | HRex Security & Privacy (SHALL) | ✅ | Every HRex requirement (sec-1…sec-20 + Da Vinci Guiding Principles) mapped onto the implementation in `HRex-mapping.md`; deployment-level items (TLS/mTLS, consent stack) documented as such. |
| spec-5 | ≤1 endpoint per coverage when discovering (SHALL) | ✅ | Single-endpoint model (conf-3 governs). |
| spec-6 | One endpoint for all coverages without discovery (SHALL) | ✅ | `routes/fhir/capability.service.js` — one PAS endpoint. |
| spec-7 | Synchronous ≤15 s (SHOULD) | ✅ | `$submit` is fully synchronous. |
| spec-8 | Subscription mechanism for updates (SHALL, client) | ✅ | Server supports rest-hook subscriptions (§spec-51..62 below). |
| spec-9 | Inquiry not for waiting on finals (NOTE) | ➖ | Note. |
| spec-10 | Payer registry for endpoints (MAY) | ➖ | Out of scope. |
| spec-11 | Bundle encoded in JSON (SHALL) | ✅ | `middleware/10-body.js`: JSON types only. |
| spec-12 | First entry is a profile-conforming Claim (SHALL) | ✅ | First entry must be the Claim; profile-required elements enforced (`routes/fhir/validate-bundle.service.js`, spike ground truth). |
| spec-13 | Transitive reference traversal (SHALL) | ✅ | BFS closure from the Claim over every reference; all must resolve in-bundle (`routes/fhir/validate-bundle.service.js`). |
| spec-14 | Each unique resource at most once (SHALL) | ✅ | Duplicate fullUrl and duplicate Type/id rejected; Claims exempt — an update payload and its echoed target share the target id in the `Claim.id` form (documented deviation). |
| spec-15 | One instance per information (SHOULD) | ➖ | Client-side. |
| spec-16 | fullUrl = REST URL or urn:uuid (SHALL) | ✅ | Stricter: urn:uuid only (documented deviation). |
| spec-17 | GUID uniqueness across submissions (SHALL) | 📄 | Request-scoped urns are canonicalized at persist; a cross-submission GUID registry is impractical for the example. |
| spec-18 | Supporting resources' references included (SHALL) | ✅ | Closure traversal — every reference from any reachable entry must resolve in-bundle. Unreferenced identity entries are tolerated (never copied); see spec-20 for attachments. |
| spec-19 | US Core for supporting resources (SHALL) | 📄 | Same as spec-1. |
| spec-20 | Supporting info via Claim.supportingInfo.valueReference (SHALL) | ✅ | Every attachment-type entry (Condition, DocumentReference, QuestionnaireResponse, MedicationRequest, Encounter, Location) must be declared via `Claim.supportingInfo[].valueReference` (sequence + category + resolvable reference) — unreachable ones are rejected too. Identity entries (Patient/Coverage/Organization/Practitioner/PractitionerRole) are never persisted; the store stays the truth. |
| spec-21 | DocumentReference for non-FHIR data (SHOULD) | ✅ | DocumentReference/QuestionnaireResponse accepted. |
| spec-22 | supportingInfo.sequence unique (SHALL) | ✅ | `routes/fhir/validate-bundle.service.js`. |
| spec-23 | All resources conform to profiles (SHALL) | ✅ | Hand-rolled enforcement of profile-claim min cardinalities + extension value shapes (`routes/fhir/validate-bundle.service.js`, spike ground truth). Terminology bindings: 📄 (offline). |
| spec-24 | Non-mustSupport elements MAY be included (MAY) | ✅ | Unknown elements ignored (README). |
| spec-25 | Ignore unsupported; modifier elements MAY error (SHALL) | ✅ | Unknown modifierExtension URLs rejected (allowlist: infoCancelled); known extension value shapes validated (infoChanged ∈ {changed, added}, certificationType/serviceItemRequestType CodeableConcept, itemTraceNumber valueIdentifier). Unknown plain extensions ignored. |
| spec-26 | Entire PAS Bundle to payer (SHALL) | 📄 | X12 275 relay = black-box payer backend (README deviations). |
| spec-27 | 275 or agreed method (MAY) | 📄 | Same. |
| spec-28 | 275 BDS01=B64, CAT02=HL (SHALL) | 📄 | Same. |
| spec-29 | Split oversized attachments (SHOULD) | 📄 | Same. |
| spec-30 | Response bundle starts with ClaimResponse (SHALL) | ✅ | `$submit`/ClaimUpdate answer with the PAS response bundle (`routes/fhir/pas.service.js pasResponseBundle`): ClaimResponse first under `urn:uuid:<its id>`, `Bundle.identifier` (urn:uuid) + `timestamp`, profile-pas-response-bundle. |
| spec-31 | Unique resources in response (SHALL) | ✅ | Each resource emitted once (BFS echo dedupes by Type/id). |
| spec-32 | One instance per information, response (SHOULD) | ➖ | Client-side. |
| spec-33 | Echo fullUrls/ids of request resources (SHALL) | ✅ | Echoed resources keep the request fullUrl and identifier; the ClaimResponse is new (`urn:uuid:<its id>` + rfc:3986 identifier). Canonicalized identity references echo under Type/id (store ids) — documented transformation. |
| spec-34 | Items echo item.sequence (SHALL) | ✅ | R4's `ClaimResponse.item.itemSequence` mirrors `Claim.item.sequence`; adjudication keys on it. |
| spec-35 | 4XX → single OperationOutcome (SHALL) | ✅ | `routes/fhir/middleware/90-errors.js`. |
| spec-36 | Modified items → A6 'Modified' adjudication (SHALL) | ✅ | `$review` per-item `modify` → X12 306 A6 in the nested reviewAction extension; `approvedUnits` only valid with `modify` (partial-quantity approval IS the modify case). Decisions map: approve→A1, deny→A3, pended→A4, cancel→C. |
| spec-37 | Authorized details in ClaimResponse.addItem (SHALL) | ✅ | modify produces `addItem` linked by itemSequence: productOrService copied from the requested item, quantity + itemAuthorizedDetail extension, adjudicated A1 under the same authorization number; re-decisions replace it. |
| spec-38 | Predictable error handling (SHOULD) | ✅ | 4XX OperationOutcome convention. |
| spec-39 | 2XX/4XX+OO; 5XX **no** OperationOutcome (SHALL) | ✅ | FHIR surface 5XX → EMPTY body (no OperationOutcome), detail logged server-side; 4XX unchanged; non-FHIR surfaces (IdP/demo) keep JSON bodies. AGENTS.md updated. |
| spec-40 | OO may carry non-fatal issues (SHOULD) | ➖ | Client-side. |
| spec-41 | Tech-staff errors not returned to provider (NOTE) | ➖ | Note. |
| spec-42 | No repetitive inquiries (SHOULD, client) | ➖ | Server rate-limits globally. |
| spec-43 | 'not-applicable' = no product/service code (SHALL) | ✅ | Inquiry items may carry a productOrService service filter: the claim matches only when one of its items' product codings intersects the requested set (system+code). data-absent-reason 'not-applicable' — or no codings at all — means no filter. Non-matching claims are silently excluded (client intent, not access control, so exclusions are never counted as suppressed). |
| spec-44 | Inquiry response references Claim or DAR (SHALL) | ✅ | The inquiry response bundle leads with the ClaimResponse — filling the profile's Claim Inquiry Response role — which references the Claim via `request`; the echoed Claim follows under its request fullUrl (§spec-45). The DAR case is n/a (entitled claims are always referenceable). Resource-level profile stamps are not applied (bundle-only stamping — documented simplification). |
| spec-45 | Return referenced Claim when needed (SHOULD) | ✅ | Claim always returned with ClaimResponse. |
| spec-46 | Current results for all items incl. changed/cancelled (SHALL) | ✅ | ClaimResponse reflects every decision. |
| spec-47 | Replaced TRN → current response (SHALL) | ✅+📄 | No TRN rotation: ClaimUpdates collapse into one stored claim, so TRN-based inquiry (M5, with the §spec-53 patient match) always resolves to the CURRENT authorization response. The IG's REF-NT/REF-BB replacement extensions do not exist in the R4 package — documented. |
| spec-48 | Replaced PA search → current response (SHALL) | ✅+📄 | Same as spec-47 (collapsed updates; the TRN never rotates). |
| spec-49 | Withhold irrelevant open PAs (MAY) | ✅ | Stricter: everything non-entitled is suppressed. |
| spec-50 | Suppression warning + alternative mechanism (SHOULD) | ✅ | Suppression warning plus a config-driven alternative-mechanism contact line (`PA_SUPPRESSION_CONTACT`; fictional 555 default). |
| spec-51 | Subscriptions for final response (SHALL) | ✅ | rest-hook delivery on every change. |
| spec-52 | Access by systems other than submitter (SHALL) | ✅ | Member/office/payer entitlements. |
| spec-53 | Member id + provider NPI match (SHALL) | ✅+📄 | TRN-form inquiries require a patient reference equal to the stored claim's patient (bare id and `Patient/<id>` normalize; a mismatch suppresses). Provider-side entitlement is office-level (token identity) rather than a per-inquiry ordering/rendering NPI match — documented simplification. |
| spec-54 | R4 Subscriptions per backport IG (SHALL) | ✅ | R4 topic-based subscriptions with the backport `filter-criteria`/`payload-content` extensions; Parameters notification per the IG's notification example. |
| spec-55 | CapabilityStatement create/update/delete (SHALL) | ✅ | CapabilityStatement declares read/search/create/update/delete; `PUT` route is creator-only. |
| spec-56 | rest-hook only (SHALL) | ✅ | channel.type fixed. |
| spec-57 | PAS Subscription profile conformance (SHALL) | ✅ | status/reason/criteria/channel enforced; criteria fixed to the topic canonical; payload content fixed `full-resource`. No handshake (delivered immediately) — deviation. |
| spec-58 | criteria = org-identifier=[sending system id] (SHALL) | ✅ | `backport-filter-criteria` `org-identifier=<id>[,<id>…]` (required) matched against the `interchangeSenderID` captured from Claim TransmissionIdentifiers at $submit; claims without it never match — deviation. |
| spec-59 | Subscriptions only by the sending system (SHALL) | ✅ | Creator-only CRUD; filter ids must equal the creator's office identifier; claims validate their sender id against the submitting office. |
| spec-60 | Notify on response change (SHALL) | ✅ | `routes/fhir/notify.service.js` on submit/update/review/cancel, org-identifier matched. |
| spec-61 | Notification includes full PAS Response Bundle (SHALL) | ✅ | history Bundle `[Parameters, PAS Response Bundle (ClaimResponse + Claim)]` per the IG notification example. |
| spec-62 | content='full-resource' only (SHALL) | ✅ | `full-resource` enforced; id-only and other content values rejected 400. |
| spec-63 | Update before new request (SHOULD, client) | ✅ | ClaimUpdate flow implemented. |
| spec-64 | Server may reject updates (MAY) | ✅ | 409 on denied/cancelled. |
| spec-65 | Updated Claim referenced in related.claim + in Bundle (SHALL) | ✅+📄 | Related targets (both `Claim/{id}` and `urn:uuid` forms) must resolve to a Claim INCLUDED in the bundle; the echoed target gets minimal validation. The `Claim.id` form (payload Claim carries the target id) = documented deviation; duplicate agreeing related entries tolerated. |
| spec-66 | Update-of-update: don't include its target (SHALL NOT) | 📄 | No update chains: updates mutate one stored claim record. |
| spec-67 | All other referenced resources included (SHALL) | ✅ | References must resolve in-bundle. |
| spec-68 | Updates carry ALL items + supportingInfo, sequences preserved (SHALL, client) | ✅+📄 | The server enforces a superset of the stored sequences: additions are allowed, omissions are a 400 naming the missing sequence. supportingInfo is NOT re-enforced: updates never mutate the stored supportingInfo (server-side immutability — documented). |
| spec-69 | infoCancelled modifier extension, valueBoolean true (SHALL) | ✅ | URL fixed to `modifierextension-infoCancelled`, carried on `modifierExtension` with `valueBoolean: true`; plain `extension` arrays are rejected for it (§spec-25 modifier allowlist). |
| spec-70 | Cancelled items also carry certificationType=3 (SHALL) | ✅ | Extension shape validated in M1; M5 enforces the composition: an `infoCancelled` item must also carry certificationType 3 (400 otherwise; the unknown-sequence check wins over it). Whole-claim cancel (claim-level certType 3) cancels every stored item without per-item certificationType (§spec-67: "no items needed"). |
| spec-71 | Changed entries carry infoChanged (SHALL) | ✅ | Flag-driven update processing. |
| spec-72 | infoChanged valueCode 'changed' (SHALL) | ✅ | valueCode validated against PASInformationChangeMode ({changed, added}) in `routes/fhir/validate-bundle.service.js`. |
| spec-73 | Pended PAs queryable ≥6 months (SHALL) | 📄 | File store retains indefinitely; retention is operational policy. |

### conformance.md

| Rule | Requirement (abridged) | Verdict | Evidence / deviation |
| --- | --- | --- | --- |
| conf-1 | Distinct endpoint per version (SHALL) | ✅ | One version modelled (2.2.1). |
| conf-2 | ≤1 endpoint per version+coverage (SHALL) | ✅ | Single-endpoint model. |
| conf-3 | One endpoint per version, all coverages (SHALL) | ✅ | `routes/fhir/capability.service.js`. |
| conf-4 | Process all mustSupport Claim/Inquiry elements (SHALL) | 📄 | mustSupport elements are preserved and returned verbatim; the adjudication engine consumes the subset it needs (documented simplification). |
| conf-5 | No error on mustSupport presence (SHALL NOT) | ✅ | Extra/unknown elements ignored. |
| conf-6 | Return mustSupport response elements (SHALL) | ✅ | Adjudications/detail/reasons echoed where modelled. |
| conf-7 | Client receives all mustSupport (SHALL) | ➖ | Client-side. |
| conf-8 | Client no error on receipt (SHALL NOT) | ➖ | Client-side. |
| conf-9 | Client sends only mustSupport (SHOULD NOT) | ➖ | Client-side. |
| conf-10 | MAY ignore non-mustSupport elements | ✅ | Implemented + documented. |
| conf-11 | Not depend on non-conforming resources (SHALL NOT) | ✅ | PAS profile conformance enforced on the Claim (`routes/fhir/validate-bundle.service.js`); attachments not US Core-profiled (spec-1 📄). |
| conf-12 | Not depend on non-mandatory/non-mustSupport elements (SHALL NOT) | ✅ | M1's enforced set = exactly the profile's min≥1 elements (verified against StructureDefinitions); mustSupport-but-optional elements (e.g. unitPrice) not required. |
| conf-13 | Pre-adoption by agreement (MAY) | ➖ | — |
| conf-14 | Omission of optional elements is not a 4xx (SHALL NOT) | ✅+📄 | `billablePeriod` is optional (bounds validated only when present; date-based checks skip when no dates exist anywhere). Audit of the other optional-element 4xx paths: `priority` is base-R4-required (min 1 — not a deviation); `Claim.insurer` stays required in this example (profile-optional) because payer/plan resolution anchors on it and inquiry/update bundles carry no Coverage to derive a payer from — documented deviation. |
| conf-15 | Use standard PAS elements (SHALL) | ✅ | PAS extensions/elements throughout. |
| conf-16 | No prescriptive placement guidance (SHALL NOT) | ✅ | README guidance is example-internal. |

### additionalinfo.md — Request for Additional Information

| Rule | Requirement (abridged) | Verdict | Evidence / deviation |
| --- | --- | --- | --- |
| ainfo-1 | Prefer initial DTR invocation (SHOULD) | 📄 | No DTR integration; documented. |
| ainfo-2 | Request additional info: PWK01 / LOINC / 102089-0 (MAY) | ✅ | `$review` pend-with-request implements all three forms (`attachmentRequests`: X12 755 PWK01 codes, LOINC attachment codes enforced against the shipped value set, single 102089-0). |
| ainfo-3 | TRN with 102089-0 = DTR context id (SHALL) | 🔧 | questionnaire-context carries the item-level itemTraceNumber TRN, falling back to the claim TRN; the seeded Questionnaire is keyed by TRN (DTR retrieval stand-in — no DTR service). |
| ainfo-4 | PAS Task profile conveys request (SHALL) | 🔧 | Server creates profile-task-shaped Tasks (meta.profile, fixed intent/reasonCode, PASTaskCodes, payer identifier, paLineNumber extension). CDex out of scope — the IG places Task creation provider-side; here the payer's server materializes the 278-response request (documented). |
| ainfo-5 | All request codes as task input (SHOULD) | 🔧 | Every requested code lands as an attachments-needed input (one per code, line-bound); no CDex to feed. |
| ainfo-6 | 102089-0 TRNs exchanged as Task.input (SHALL) | ✅ | The questionnaire task carries the TRN as its questionnaire-context input (valueString + paLineNumber). |
| ainfo-7 | Separate Task per request type (SHALL) | ✅ | One Task per request type per item: PWK01, LOINC, and questionnaire requests each get their own Task. |

## Summary counts

- spec: 73 rules — ✅ 55 · 🔧 0 · 🛠️ 0 · 📄 10 · ➖ 8 (compound rows counted
  once under the leading emoji: spec-47/48/53/68 and spec-65's ✅+📄 under ✅;
  the table above is authoritative per row).
- conf: 16 rules — ✅ 11 · 🔧 0 · 🛠️ 0 · 📄 1 · ➖ 4 (conf-14's ✅+📄 under ✅).
- ainfo: 7 rules — ✅ 3 · 🔧 3 · 📄 1.

## Milestone map (what each milestone closes)

- **M1 — input conformance:** ✅ DONE — spec-12/13/14/18/20/23/25/65/69/70(shape)/72, conf-11/12.
- **M2 — response & error shape:** ✅ DONE — spec-30/31/33/34/36/37/39.
- **M3 — subscriptions:** ✅ DONE — spec-54/55/56/57/58/59/60/61/62.
- **M4 — FAM:** ✅ DONE — ainfo-2/6/7 implemented; ainfo-3/4/5 as documented
  stand-ins; CommunicationRequest mapping documented, not implemented.
- **M5 — inquiry & update composition:** ✅ DONE — spec-43/44/47/48/50/53/68/70(composition), conf-14.
- **M6 — docs:** ✅ DONE — spec-4 HRex mapping (`HRex-mapping.md`), README
  deviations expanded, AGENTS.md validator-pipeline invariant, CapabilityStatement
  §spec-55/56 documentation.
- **M7 — user-behavior hardening + quality:** ✅ DONE — cross-surface isolation
  (hardening.test.js: cross-payer $review, member × subscriptions, member-record
  fail-closed) on top of fam.test.js's Task/$submit-attachment coverage; data
  integrity (no cancelled-item resurrection, duplicate submissions distinct,
  64kb limit on $review/$submit-attachment/Subscription, modify-without-quantity);
  coverage gates green (242 tests, ≥97% branches everywhere); demo extended (FAM
  flow + IG-format notification receipt); CI Node 20/22/24 verified. The four
  `npm audit` moderates remain the documented dev-only c8-chain advisories.
