#!/usr/bin/env node

/**
 * Norwegian Energy Regulation MCP -- stdio entry point.
 *
 * Provides MCP tools for querying Norwegian energy regulators:
 *   - NVE (Norges vassdrags- og energidirektorat)
 *   - RME (Reguleringsmyndigheten for energi)
 *   - Statnett SF (TSO — grid codes, balancing)
 *   - DSB (Direktoratet for samfunnssikkerhet og beredskap)
 *
 * Tool prefix: no_energy_
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  listRegulators,
  searchRegulations,
  getRegulationByReference,
  searchGridCodes,
  getGridCode,
  searchDecisions,
  getMetadataValue,
  getRecordCounts,
  getRegulationCountByRegulator,
} from "./db.js";
import { buildCitation, buildItemAttribution } from "./citation.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let pkgVersion = "0.1.0";
try {
  const pkg = JSON.parse(
    readFileSync(join(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  pkgVersion = pkg.version;
} catch {
  // fallback to default
}

const SERVER_NAME = "norwegian-energy-regulation-mcp";

// --- Tool definitions ---

const TOOLS = [
  {
    name: "no_energy_search_regulations",
    description:
      "Search across Norwegian energy regulations from NVE, RME, and DSB. Returns lover, forskrifter, veiledninger, and retningslinjer. Supports Norwegian-language queries (e.g., 'energiloven', 'konsesjon', 'elsikkerhet', 'vannkraft', 'nettleie').",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "Search query in Norwegian or English (e.g., 'energiloven', 'konsesjon', 'elsikkerhet', 'vannkraft', 'nettleie')",
        },
        regulator: {
          type: "string",
          enum: ["nve", "rme", "dsb"],
          description: "Filter by regulator. Optional.",
        },
        type: {
          type: "string",
          enum: ["lov", "forskrift", "veiledning", "retningslinje"],
          description: "Filter by regulation type. Optional.",
        },
        status: {
          type: "string",
          enum: ["in_force", "repealed", "draft"],
          description: "Filter by status. Defaults to all.",
        },
        limit: {
          type: "number",
          description: "Maximum results (default 20, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "no_energy_get_regulation",
    description:
      "Get a specific Norwegian energy regulation by its reference string (e.g., 'LOV-1990-06-29-50'). Returns full text.",
    inputSchema: {
      type: "object" as const,
      properties: {
        reference: {
          type: "string",
          description: "Regulation reference (e.g., 'LOV-1990-06-29-50')",
        },
      },
      required: ["reference"],
    },
  },
  {
    name: "no_energy_search_grid_codes",
    description:
      "Search Statnett grid codes (FOSA/FOS), balancing rules, Nord Pool integration, and capacity allocation. Covers systemdrift, balansetjenester, frekvens, nettilknytning, and reservemarked.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "Search query (e.g., 'systemdrift', 'balansetjenester', 'frekvens', 'nettilknytning', 'reservemarked')",
        },
        code_type: {
          type: "string",
          enum: ["technical_regulation", "market_regulation", "grid_connection", "balancing", "ancillary_services"],
          description: "Filter by code type. Optional.",
        },
        limit: {
          type: "number",
          description: "Maximum results (default 20, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "no_energy_get_grid_code",
    description:
      "Get a specific Statnett grid code document by its database ID. Returns full text.",
    inputSchema: {
      type: "object" as const,
      properties: {
        document_id: {
          type: "number",
          description: "Grid code document ID (from search results)",
        },
      },
      required: ["document_id"],
    },
  },
  {
    name: "no_energy_search_decisions",
    description:
      "Search RME network tariff decisions, revenue cap determinations, and market methodology approvals. Covers nettleie, inntektsramme, tariffering, and tredjepartstilgang.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "Search query (e.g., 'nettleie', 'inntektsramme', 'tariffering', 'tredjepartstilgang')",
        },
        decision_type: {
          type: "string",
          enum: ["tariff", "revenue_cap", "methodology", "benchmark", "complaint", "market_monitoring"],
          description: "Filter by decision type. Optional.",
        },
        limit: {
          type: "number",
          description: "Maximum results (default 20, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "no_energy_about",
    description:
      "Norwegian energy regulation MCP server. Covers NVE (concessions and water resources), RME (network tariffs and market supervision), Statnett (grid codes and balancing), and DSB (electrical and gas safety).",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
    },
  },
  {
    name: "no_energy_list_sources",
    description:
      "List data sources with record counts, provenance URLs, and last refresh dates.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
    },
  },
  {
    name: "no_energy_check_data_freshness",
    description:
      "Check data freshness for each source. Reports staleness and provides update instructions.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
    },
  },
];

// --- Zod schemas ---

const SearchRegulationsArgs = z.object({
  query: z.string().min(1),
  regulator: z
    .enum(["nve", "rme", "dsb"])
    .optional(),
  type: z
    .enum(["lov", "forskrift", "veiledning", "retningslinje"])
    .optional(),
  status: z.enum(["in_force", "repealed", "draft"]).optional(),
  limit: z.number().int().positive().max(100).optional(),
});

const GetRegulationArgs = z.object({
  reference: z.string().min(1),
});

const SearchGridCodesArgs = z.object({
  query: z.string().min(1),
  code_type: z
    .enum([
      "technical_regulation",
      "market_regulation",
      "grid_connection",
      "balancing",
      "ancillary_services",
    ])
    .optional(),
  limit: z.number().int().positive().max(100).optional(),
});

const GetGridCodeArgs = z.object({
  document_id: z.number().int().positive(),
});

const SearchDecisionsArgs = z.object({
  query: z.string().min(1),
  decision_type: z
    .enum(["tariff", "revenue_cap", "methodology", "benchmark", "complaint", "market_monitoring"])
    .optional(),
  limit: z.number().int().positive().max(100).optional(),
});

// --- Helpers ---

let _cachedBuildDate: string | null = null;

function dbBuildDate(): string {
  if (_cachedBuildDate) return _cachedBuildDate;
  try {
    _cachedBuildDate = getMetadataValue("build_date") ?? "unknown";
  } catch {
    _cachedBuildDate = "unknown";
  }
  return _cachedBuildDate;
}

function makeMeta() {
  return {
    _meta: {
      disclaimer:
        "Reference data only — not legal or regulatory advice. Verify against official sources.",
      data_source:
        "Norwegian energy regulators (nve.no, statnett.no, dsb.no)",
      database_built: dbBuildDate(),
    },
  };
}

function textContent(data: unknown) {
  const payload =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? { ...(data as unknown as Record<string, unknown>), ...makeMeta() }
      : { data, ...makeMeta() };
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
    ],
  };
}

function errorContent(message: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message, ...makeMeta() }, null, 2),
      },
    ],
    isError: true as const,
  };
}

// --- Server setup ---

const server = new Server(
  { name: SERVER_NAME, version: pkgVersion },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      case "no_energy_search_regulations": {
        const parsed = SearchRegulationsArgs.parse(args);
        const results = searchRegulations({
          query: parsed.query,
          regulator: parsed.regulator,
          type: parsed.type,
          status: parsed.status,
          limit: parsed.limit,
        });
        const resultsWithCitation = results.map((__r) => {
          const __row = __r as unknown as Record<string, unknown>;
          return {
            ...__row,
            _citation: buildItemAttribution(
              __row["url"] != null ? String(__row["url"]) : (__row["source_url"] != null ? String(__row["source_url"]) : undefined),
            ),
          };
        });
        return textContent({ results: resultsWithCitation, count: resultsWithCitation.length });
      }

      case "no_energy_get_regulation": {
        const parsed = GetRegulationArgs.parse(args);
        const regulation = getRegulationByReference(parsed.reference);
        if (!regulation) {
          return errorContent(`Regulation not found: ${parsed.reference}`);
        }
        const r = regulation as unknown as Record<string, unknown>;
        return textContent({
          ...r,
          _citation: buildCitation(
            String(r.reference ?? parsed.reference),
            String(r.title ?? r.reference ?? parsed.reference),
            "no_energy_get_regulation",
            { reference: parsed.reference },
          ),
        });
      }

      case "no_energy_search_grid_codes": {
        const parsed = SearchGridCodesArgs.parse(args);
        const results = searchGridCodes({
          query: parsed.query,
          code_type: parsed.code_type,
          limit: parsed.limit,
        });
        const resultsWithCitation = results.map((__r) => {
          const __row = __r as unknown as Record<string, unknown>;
          return {
            ...__row,
            _citation: buildItemAttribution(
              __row["url"] != null ? String(__row["url"]) : (__row["source_url"] != null ? String(__row["source_url"]) : undefined),
            ),
          };
        });
        return textContent({ results: resultsWithCitation, count: resultsWithCitation.length });
      }

      case "no_energy_get_grid_code": {
        const parsed = GetGridCodeArgs.parse(args);
        const code = getGridCode(parsed.document_id);
        if (!code) {
          return errorContent(`Grid code not found: ID ${parsed.document_id}`);
        }
        const c = code as unknown as Record<string, unknown>;
        return textContent({
          ...c,
          _citation: buildCitation(
            String(c.reference ?? c.title ?? `grid-code-${parsed.document_id}`),
            String(c.title ?? `Grid Code ${parsed.document_id}`),
            "no_energy_get_grid_code",
            { document_id: String(parsed.document_id) },
          ),
        });
      }

      case "no_energy_search_decisions": {
        const parsed = SearchDecisionsArgs.parse(args);
        const results = searchDecisions({
          query: parsed.query,
          decision_type: parsed.decision_type,
          limit: parsed.limit,
        });
        const resultsWithCitation = results.map((__r) => {
          const __row = __r as unknown as Record<string, unknown>;
          return {
            ...__row,
            _citation: buildItemAttribution(
              __row["url"] != null ? String(__row["url"]) : (__row["source_url"] != null ? String(__row["source_url"]) : undefined),
            ),
          };
        });
        return textContent({ results: resultsWithCitation, count: resultsWithCitation.length });
      }

      case "no_energy_about": {
        const regulators = listRegulators();
        return textContent({
          name: SERVER_NAME,
          version: pkgVersion,
          description:
            "Norwegian energy regulation MCP server. Covers NVE (concessions and water resources), RME (network tariffs and market supervision), Statnett (grid codes and balancing), and DSB (electrical and gas safety).",
          regulators: regulators.map((r) => ({
            id: r.id,
            name: r.name,
            url: r.url,
          })),
          tools: TOOLS.map((t) => ({ name: t.name, description: t.description })),
        });
      }

      case "no_energy_list_sources": {
        const counts = getRecordCounts();
        const sources = [
          {
            id: "nve",
            name: "NVE (Norges vassdrags- og energidirektorat)",
            url: "https://nve.no",
            record_count: getRegulationCountByRegulator("nve"),
            data_type: "regulations",
            last_refresh: dbBuildDate(),
            refresh_frequency: "quarterly",
          },
          {
            id: "rme",
            name: "RME (Reguleringsmyndigheten for energi)",
            url: "https://nve.no/reguleringsmyndigheten",
            record_count:
              getRegulationCountByRegulator("rme") + counts.decisions,
            data_type: "regulations + decisions",
            last_refresh: dbBuildDate(),
            refresh_frequency: "quarterly",
          },
          {
            id: "statnett",
            name: "Statnett SF (Norwegian TSO)",
            url: "https://statnett.no",
            record_count: counts.grid_codes,
            data_type: "grid_codes",
            last_refresh: dbBuildDate(),
            refresh_frequency: "quarterly",
          },
          {
            id: "dsb",
            name: "DSB (Direktoratet for samfunnssikkerhet og beredskap)",
            url: "https://dsb.no",
            record_count: getRegulationCountByRegulator("dsb"),
            data_type: "regulations",
            last_refresh: dbBuildDate(),
            refresh_frequency: "quarterly",
          },
        ];
        return textContent({
          sources,
          total_records: counts.regulations + counts.grid_codes + counts.decisions,
        });
      }

      case "no_energy_check_data_freshness": {
        const buildDate = dbBuildDate();
        const buildMs = buildDate !== "unknown" ? Date.parse(buildDate) : NaN;
        const nowMs = Date.now();

        const frequencyDays: Record<string, number> = {
          quarterly: 90,
        };

        const sourceEntries = [
          { source: "NVE (nve.no)", frequency: "quarterly" },
          { source: "RME (nve.no/reguleringsmyndigheten)", frequency: "quarterly" },
          { source: "Statnett (statnett.no)", frequency: "quarterly" },
          { source: "DSB (dsb.no)", frequency: "quarterly" },
        ];

        const rows = sourceEntries.map((s) => {
          let status = "Unknown";
          if (!isNaN(buildMs)) {
            const thresholdMs = (frequencyDays[s.frequency] ?? 90) * 86_400_000;
            const ageMs = nowMs - buildMs;
            if (ageMs <= thresholdMs) {
              status = "Current";
            } else if (ageMs <= thresholdMs * 1.5) {
              status = "Due";
            } else {
              status = "OVERDUE";
            }
          }
          return { source: s.source, last_refresh: buildDate, frequency: s.frequency, status };
        });

        const header = "| Source | Last Refresh | Frequency | Status |";
        const sep = "|---|---|---|---|";
        const tableRows = rows.map(
          (r) => `| ${r.source} | ${r.last_refresh} | ${r.frequency} | ${r.status} |`,
        );
        const table = [header, sep, ...tableRows].join("\n");

        const updateInstructions =
          "To refresh data, run: npx tsx scripts/ingest-all.ts --force";

        return textContent({
          freshness_table: table,
          build_date: buildDate,
          update_instructions: updateInstructions,
          entries: rows,
        });
      }

      default:
        return errorContent(`Unknown tool: ${name}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorContent(`Error in ${name}: ${message}`);
  }
});

// --- Main ---

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`${SERVER_NAME} v${pkgVersion} running on stdio\n`);
}

main().catch((err) => {
  process.stderr.write(
    `Fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
