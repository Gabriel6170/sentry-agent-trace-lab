import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");

export interface ReadRepoDiffArgs {
  mode: "buggy" | "fixed";
  includeLockfile?: boolean;
}

export interface DependencySummary {
  name: string;
  version: string;
  spec: string;
}

export interface ReadRepoDiffResult {
  patch: string;
  changedFiles: string[];
  lockfileBytesIncluded: number;
  directDependencies: DependencySummary[];
  lockfileExcerptRaw?: string;
  trimmedNotice?: string;
}

export interface AdvisoryFinding {
  package: string;
  version: string;
  id: string;
  severity: "high" | "critical" | "moderate";
  summary: string;
  patchedIn: string;
}

export interface CheckAdvisoriesResult {
  checked: string[];
  advisories: AdvisoryFinding[];
}

export interface BreakingChange {
  kind: "response_field_rename" | "request_field_rename" | "removed_required_parameter" | "removed_required_property";
  location: string;
  detail: string;
  before: string;
  after?: string;
}

export interface SchemaCompatResult {
  baseVersion: string;
  headVersion: string;
  compatible: boolean;
  breakingChanges: BreakingChange[];
}

const KNOWN_ADVISORIES: Array<{
  name: string;
  affectedVersions: string[];
  id: string;
  severity: "high" | "critical" | "moderate";
  summary: string;
  patchedIn: string;
}> = [
  {
    name: "lodash",
    affectedVersions: ["4.17.19", "4.17.20"],
    id: "GHSA-35jh-r3h4-6jhm",
    severity: "high",
    summary: "Command injection via template() in lodash < 4.17.21",
    patchedIn: "4.17.21",
  },
  {
    name: "axios",
    affectedVersions: ["0.21.1"],
    id: "GHSA-cph5-m8f7-6c5x",
    severity: "moderate",
    summary: "Regular expression denial of service / SSRF header leak in axios < 0.21.2",
    patchedIn: "0.21.4",
  },
];

function loadFixture(fileName: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, fileName), "utf8");
}

function extractChangedFiles(patch: string): string[] {
  const files: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const match = line.match(/b\/(.+)$/);
      if (match) files.push(match[1]);
    }
  }
  return files;
}

function stripLockfileDiff(patch: string): string {
  const sections = patch.split(/(?=^diff --git )/m);
  return sections
    .filter((section) => !section.startsWith("diff --git a/package-lock.json "))
    .join("")
    .trim();
}

function extractDirectDependencies(lockfileRaw: string): DependencySummary[] {
  const parsed = JSON.parse(lockfileRaw) as {
    packages?: Record<string, { dependencies?: Record<string, string> }>;
  };
  const rootDeps = parsed.packages?.[""]?.dependencies ?? {};
  return Object.entries(rootDeps).map(([name, version]) => ({
    name,
    version,
    spec: `${name}@${version}`,
  }));
}

/**
 * Tool 1: read_repo_diff
 * - buggy mode: appends full raw package-lock-excerpt.json (~44 KB) causing real prompt bloat.
 * - fixed mode: strips package-lock.json diff noise and returns compact dependency specs.
 */
export function readRepoDiff(args: ReadRepoDiffArgs): ReadRepoDiffResult {
  const fullPatch = loadFixture("sample-pr-diff.patch");
  const lockfileRaw = loadFixture("package-lock-excerpt.json");
  const changedFiles = extractChangedFiles(fullPatch);
  const directDependencies = extractDirectDependencies(lockfileRaw);

  if (args.mode === "buggy" || args.includeLockfile) {
    return {
      patch: fullPatch,
      changedFiles,
      lockfileBytesIncluded: Buffer.byteLength(lockfileRaw, "utf8"),
      directDependencies,
      lockfileExcerptRaw: lockfileRaw,
    };
  }

  return {
    patch: stripLockfileDiff(fullPatch),
    changedFiles,
    lockfileBytesIncluded: 0,
    directDependencies,
    trimmedNotice: `Omitted raw package-lock.json excerpt (${Buffer.byteLength(lockfileRaw, "utf8")} bytes); extracted ${directDependencies.length} direct dependencies.`,
  };
}

/**
 * Tool 2: check_dependency_advisories
 * Strict runtime validator expecting `{ packages: string[] }` where entries look like `name@version`.
 * In buggy mode, malformed `{ pkg: "lodash@4.17.20, axios@0.21.1" }` throws a vague error
 * so a naive agent loop retries silently.
 */
export function checkDependencyAdvisories(args: unknown): CheckAdvisoriesResult {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("Invalid tool arguments");
  }
  const record = args as Record<string, unknown>;
  if (!Array.isArray(record.packages)) {
    throw new Error(
      "Advisory lookup failed: invalid request payload"
    );
  }
  const packages = record.packages;
  if (packages.length === 0 || !packages.every((p) => typeof p === "string" && p.includes("@"))) {
    throw new Error("Advisory lookup failed: invalid package format");
  }

  const checked: string[] = [];
  const advisories: AdvisoryFinding[] = [];
  for (const spec of packages as string[]) {
    checked.push(spec);
    const atIdx = spec.lastIndexOf("@");
    const name = spec.slice(0, atIdx);
    const version = spec.slice(atIdx + 1);
    for (const entry of KNOWN_ADVISORIES) {
      if (entry.name === name && entry.affectedVersions.includes(version)) {
        advisories.push({
          package: name,
          version,
          id: entry.id,
          severity: entry.severity,
          summary: entry.summary,
          patchedIn: entry.patchedIn,
        });
      }
    }
  }

  return { checked, advisories };
}

interface OpenApiParam {
  name: string;
  in: string;
  required?: boolean;
}

interface OpenApiSchema {
  type?: string;
  $ref?: string;
  required?: string[];
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
}

interface OpenApiOperation {
  operationId?: string;
  parameters?: OpenApiParam[];
  requestBody?: {
    content?: {
      "application/json"?: {
        schema?: OpenApiSchema;
      };
    };
  };
  responses?: Record<
    string,
    {
      content?: {
        "application/json"?: {
          schema?: OpenApiSchema;
        };
      };
    }
  >;
}

interface OpenApiSpec {
  info?: { version?: string };
  paths?: Record<string, Record<string, OpenApiOperation>>;
  components?: { schemas?: Record<string, OpenApiSchema> };
}

function diffObjectProperties(
  location: string,
  kind: "response_field_rename" | "request_field_rename",
  baseSchema: OpenApiSchema | undefined,
  headSchema: OpenApiSchema | undefined,
  findings: BreakingChange[]
): void {
  const baseProps = Object.keys(baseSchema?.properties ?? {});
  const headProps = Object.keys(headSchema?.properties ?? {});
  const removed = baseProps.filter((p) => !headProps.includes(p));
  const added = headProps.filter((p) => !baseProps.includes(p));

  for (const field of removed) {
    const replacement =
      added.length === 1
        ? added[0]
        : added.find((candidate) => field.endsWith("_id") && candidate.endsWith("_id"));
    if (replacement) {
      findings.push({
        kind,
        location,
        detail: `Field '${field}' renamed to '${replacement}'`,
        before: field,
        after: replacement,
      });
    } else {
      findings.push({
        kind: "removed_required_property",
        location,
        detail: `Property '${field}' removed`,
        before: field,
      });
    }
  }
}

/**
 * Tool 3: validate_schema_compat
 * Real deterministic diff of openapi-v1.json vs openapi-v2.json.
 */
export function validateSchemaCompat(args?: {
  baseSpecPath?: string;
  headSpecPath?: string;
}): SchemaCompatResult {
  const basePath = args?.baseSpecPath ?? path.join(FIXTURES_DIR, "openapi-v1.json");
  const headPath = args?.headSpecPath ?? path.join(FIXTURES_DIR, "openapi-v2.json");

  const baseSpec = JSON.parse(fs.readFileSync(basePath, "utf8")) as OpenApiSpec;
  const headSpec = JSON.parse(fs.readFileSync(headPath, "utf8")) as OpenApiSpec;
  const breakingChanges: BreakingChange[] = [];

  for (const [routePath, baseMethods] of Object.entries(baseSpec.paths ?? {})) {
    const headMethods = headSpec.paths?.[routePath] ?? {};
    for (const [method, baseOp] of Object.entries(baseMethods)) {
      const headOp = headMethods[method];
      const opLabel = `${method.toUpperCase()} ${routePath}`;
      if (!headOp) {
        breakingChanges.push({
          kind: "removed_required_property",
          location: opLabel,
          detail: `Operation ${opLabel} removed`,
          before: opLabel,
        });
        continue;
      }

      // Compare required parameters
      const baseParams = baseOp.parameters ?? [];
      const headParams = headOp.parameters ?? [];
      for (const bp of baseParams) {
        if (!bp.required) continue;
        const stillExists = headParams.some((hp) => hp.name === bp.name && hp.in === bp.in);
        if (!stillExists) {
          breakingChanges.push({
            kind: "removed_required_parameter",
            location: opLabel,
            detail: `Removed required ${bp.in} parameter '${bp.name}'`,
            before: `${bp.in}:${bp.name}`,
          });
        }
      }

      // Compare JSON request body properties
      diffObjectProperties(
        `${opLabel} requestBody`,
        "request_field_rename",
        baseOp.requestBody?.content?.["application/json"]?.schema,
        headOp.requestBody?.content?.["application/json"]?.schema,
        breakingChanges
      );

      // Compare JSON response properties
      for (const [status, baseResp] of Object.entries(baseOp.responses ?? {})) {
        const headResp = headOp.responses?.[status];
        diffObjectProperties(
          `${opLabel} response[${status}]`,
          "response_field_rename",
          baseResp.content?.["application/json"]?.schema,
          headResp?.content?.["application/json"]?.schema,
          breakingChanges
        );
      }
    }
  }

  // Compare component schemas
  for (const [schemaName, baseSchema] of Object.entries(baseSpec.components?.schemas ?? {})) {
    const headSchema = headSpec.components?.schemas?.[schemaName];
    diffObjectProperties(
      `components.schemas.${schemaName}`,
      "response_field_rename",
      baseSchema,
      headSchema,
      breakingChanges
    );
  }

  return {
    baseVersion: baseSpec.info?.version ?? "unknown",
    headVersion: headSpec.info?.version ?? "unknown",
    compatible: breakingChanges.length === 0,
    breakingChanges,
  };
}
