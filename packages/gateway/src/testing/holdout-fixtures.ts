export type HoldoutDuplicateKind = 'canonical' | 'exact_duplicate' | 'near_duplicate';

/**
 * Single synthetic public-news item in a frozen offline holdout benchmark batch.
 */
export interface HoldoutNewsItem {
  readonly id: string;
  readonly canonicalId: string;
  readonly duplicateKind: HoldoutDuplicateKind;
  readonly source: string;
  readonly publishedAt: string;
  readonly title: string;
  readonly url: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

/**
 * Canonical deduplicated output expected from Phase 1-3 regression and A/B/C benchmarks.
 */
export interface HoldoutCanonicalOutput {
  readonly datasetId: string;
  readonly inputCount: number;
  readonly dedupedCount: number;
  readonly canonicalIds: readonly string[];
  readonly removedItemIds: readonly string[];
  readonly dedupedItems: readonly {
    readonly canonicalId: string;
    readonly title: string;
    readonly summary: string;
    readonly source: string;
    readonly publishedAt: string;
    readonly tags: readonly string[];
  }[];
}

/**
 * Frozen offline holdout dataset bundle with verified canonical output SHA-256.
 */
export interface HoldoutNewsBatch {
  readonly datasetId: string;
  readonly version: number;
  readonly items: readonly HoldoutNewsItem[];
  readonly expectedCanonicalOutput: HoldoutCanonicalOutput;
  readonly expectedContentSha256: string;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  const entries = Object.values(value as Record<string, unknown>);
  for (const entry of entries) {
    deepFreeze(entry);
  }
  return value;
}

const RAW_ITEMS: readonly HoldoutNewsItem[] = [
  {
    id: 'news-001',
    canonicalId: 'news-001',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-energy',
    publishedAt: '2026-10-01T08:00:00Z',
    title: 'Grid-Scale LFP Battery Array Reaches 94 Percent Round-Trip Efficiency',
    url: 'https://example.invalid/news/001',
    summary:
      'A municipal utility completed a 12-month telemetry audit of its 400 MWh lithium-iron-phosphate substation array, recording 94.2 percent AC-to-AC efficiency across 310 full cycles.',
    tags: ['energy', 'grid-storage', 'telemetry'],
  },
  {
    id: 'news-002',
    canonicalId: 'news-002',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-systems',
    publishedAt: '2026-10-01T09:15:00Z',
    title: 'Open-Source RISC-V Vector Compiler Cuts Matrix Kernel Latency by 18 Percent',
    url: 'https://example.invalid/news/002',
    summary:
      'Maintainers of an open-source compiler backend published vector register allocation improvements for RVV 1.0 cores, reducing dense GEMM microbenchmark latency by 18 percent.',
    tags: ['compilers', 'risc-v', 'open-source'],
  },
  {
    id: 'news-003',
    canonicalId: 'news-003',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-logistics',
    publishedAt: '2026-10-01T10:30:00Z',
    title: 'Northern Container Terminal Completes Automated Gantry Telemetry Trial',
    url: 'https://example.invalid/news/003',
    summary:
      'Port engineers concluded a 90-day remote crane telemetry pilot across four berths, cutting container handoff idle intervals from 14 minutes to 9 minutes.',
    tags: ['logistics', 'ports', 'automation'],
  },
  {
    id: 'news-004',
    canonicalId: 'news-004',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-civic',
    publishedAt: '2026-10-01T11:45:00Z',
    title: 'Metro Rail Authority Launches Weekly Contactless Fare-Capping Standard',
    url: 'https://example.invalid/news/004',
    summary:
      'Commuters using open-loop contactless cards on regional rail and bus corridors will now receive automatic weekly fare caps without pre-purchasing passes.',
    tags: ['transit', 'civic-tech', 'payments'],
  },
  {
    id: 'news-005',
    canonicalId: 'news-005',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-climate',
    publishedAt: '2026-10-01T13:00:00Z',
    title: 'Coastal Desalination Pilot Validates Low-Pressure Reverse Osmosis Membranes',
    url: 'https://example.invalid/news/005',
    summary:
      'Independent lab tests of thin-film composite membranes showed a 12 percent reduction in specific energy consumption under brackish feedwater conditions.',
    tags: ['water', 'materials', 'sustainability'],
  },
  {
    id: 'news-006',
    canonicalId: 'news-006',
    duplicateKind: 'canonical',
    source: 'synthetic-wire-fintech',
    publishedAt: '2026-10-01T14:20:00Z',
    title: 'Regional Clearing Consortium Finalizes ISO 20022 Instant Settlement Schema',
    url: 'https://example.invalid/news/006',
    summary:
      'Twelve participating clearing banks ratified a strict canonical JSON-to-ISO-20022 remittance mapping for sub-ten-second interbank settlement.',
    tags: ['fintech', 'settlement', 'standards'],
  },
  {
    id: 'news-007',
    canonicalId: 'news-001',
    duplicateKind: 'exact_duplicate',
    source: 'synthetic-syndication-mirror',
    publishedAt: '2026-10-01T08:05:00Z',
    title: 'Grid-Scale LFP Battery Array Reaches 94 Percent Round-Trip Efficiency',
    url: 'https://example.invalid/mirror/007',
    summary:
      'A municipal utility completed a 12-month telemetry audit of its 400 MWh lithium-iron-phosphate substation array, recording 94.2 percent AC-to-AC efficiency across 310 full cycles.',
    tags: ['energy', 'grid-storage', 'telemetry'],
  },
  {
    id: 'news-008',
    canonicalId: 'news-003',
    duplicateKind: 'exact_duplicate',
    source: 'synthetic-syndication-mirror',
    publishedAt: '2026-10-01T10:36:00Z',
    title: 'Northern Container Terminal Completes Automated Gantry Telemetry Trial',
    url: 'https://example.invalid/mirror/008',
    summary:
      'Port engineers concluded a 90-day remote crane telemetry pilot across four berths, cutting container handoff idle intervals from 14 minutes to 9 minutes.',
    tags: ['logistics', 'ports', 'automation'],
  },
  {
    id: 'news-009',
    canonicalId: 'news-002',
    duplicateKind: 'near_duplicate',
    source: 'synthetic-digest-systems',
    publishedAt: '2026-10-01T09:40:00Z',
    title: '[WIRE] Open-source RISC-V vector compiler cuts matrix kernel latency by 18%',
    url: 'https://example.invalid/digest/009',
    summary:
      'Maintainers of an open-source compiler backend published vector register allocation updates for RVV 1.0 cores, lowering dense GEMM microbenchmark latency by 18%.',
    tags: ['compilers', 'risc-v', 'open-source'],
  },
  {
    id: 'news-010',
    canonicalId: 'news-006',
    duplicateKind: 'near_duplicate',
    source: 'synthetic-digest-fintech',
    publishedAt: '2026-10-01T14:55:00Z',
    title: 'UPDATE: Regional Clearing Consortium Finalizes ISO-20022 Instant Settlement Schema',
    url: 'https://example.invalid/digest/010',
    summary:
      'Twelve participating clearing banks ratified a strict canonical JSON-to-ISO-20022 remittance mapping for sub-10-second interbank settlement.',
    tags: ['fintech', 'settlement', 'standards'],
  },
];

const EXPECTED_CANONICAL_OUTPUT: HoldoutCanonicalOutput = {
  datasetId: 'HOLDOUT_NEWS_BATCH_V1',
  inputCount: 10,
  dedupedCount: 6,
  canonicalIds: ['news-001', 'news-002', 'news-003', 'news-004', 'news-005', 'news-006'],
  removedItemIds: ['news-007', 'news-008', 'news-009', 'news-010'],
  dedupedItems: RAW_ITEMS.filter((item) => item.duplicateKind === 'canonical').map((item) => ({
    canonicalId: item.canonicalId,
    title: item.title,
    summary: item.summary,
    source: item.source,
    publishedAt: item.publishedAt,
    tags: [...item.tags],
  })),
};

/**
 * Frozen synthetic public-news dataset (10 items: 6 canonical, 2 exact duplicates, 2 near-duplicates)
 * for Phase 1-3 offline regression and A/B/C benchmarking.
 */
export const HOLDOUT_NEWS_BATCH_V1: HoldoutNewsBatch = deepFreeze({
  datasetId: 'HOLDOUT_NEWS_BATCH_V1',
  version: 1,
  items: RAW_ITEMS,
  expectedCanonicalOutput: EXPECTED_CANONICAL_OUTPUT,
  expectedContentSha256: '55ce518189c9c2906ca4a894743bdd59b22aa676d05622581a0cac1011477897',
});
