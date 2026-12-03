# Synthetic resilient v3 compatibility fixtures

All order identities, dates, values, and merchandise facts are synthetic. Use each envelope's `batchId`, `window`, `coverage.discoveryDate`, and `coverage.orderLimit` as the expected invocation.

| Fixture | Expected result |
| --- | --- |
| `complete-empty.json` | Exit 0. No selected, excluded, or outside-window cards. All counts are zero. |
| `complete-bill-only.json` | Exit 0. One bill exclusion, zero selected and zero outcomes. Legacy merchandise projection is empty. |
| `partial-mixed.json` | Exit 2. One verified order, one unresolved order, one bill exclusion, one wallet exclusion, and one outside-window record. The projection contains only the verified order. |
| `partial-retail-mixed.json` | Exit 2. Same verified projection and counts as the existing mixed case. The unresolved reason is `RETAIL_ITEM_FACTS_UNVERIFIED`. A pre-Phase 1 PAL consumer rejects this fixture. |
| `reject-v2.json` | Structurally valid v2 empty envelope. Reject before projection or synchronization. |
| `reject-v3-wrong-bill-count.json` | Reject the v3 envelope whose bill count disagrees with the exclusion partition. |

The producer's unit tests check these files against the same runtime validator used before atomic publication.
