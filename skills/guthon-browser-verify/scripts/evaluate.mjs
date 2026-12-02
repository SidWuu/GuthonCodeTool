import { readFileSync } from "node:fs";

function requireRecord(value, path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError(`${path} must be an object`);
    }
}

function hasText(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function requireUniqueId(value, seen, path) {
    if (!hasText(value) || seen.has(value)) {
        throw new TypeError(`${path} must be a unique non-empty string`);
    }
    seen.add(value);
}

function readStatus(value, allowed, path) {
    if (value === undefined) {
        return "unknown";
    }
    requireRecord(value, path);
    if (!allowed.includes(value.status)) {
        throw new TypeError(`${path}.status must be one of: ${allowed.join(", ")}`);
    }
    return value.status;
}

function evaluateCase(testCase, caseIds) {
    requireRecord(testCase, "case");
    const { caseId, required, checks } = testCase;
    requireUniqueId(caseId, caseIds, "caseId");
    if (typeof required !== "boolean" || !Array.isArray(checks)) {
        throw new TypeError(`${caseId} must declare a boolean required and a checks array`);
    }

    const issues = [];
    const gates = {};
    for (const field of ["target", "version", "trigger"]) {
        const record = testCase[field];
        const status = readStatus(record, ["verified", "mismatch", "unknown"], `${caseId}.${field}`);
        gates[field] = hasText(record?.ref) ? status : "unknown";
        if (gates[field] !== "verified") {
            const suffix = gates[field] === "mismatch" ? "MISMATCH" : "UNVERIFIED";
            issues.push({ code: `${field.toUpperCase()}_${suffix}` });
        }
    }

    const checkIds = new Set();
    let hasMismatch = false;
    let allMatch = checks.length > 0;
    if (!allMatch) {
        issues.push({ code: "NO_CHECKS" });
    }
    for (const check of checks) {
        requireRecord(check, `${caseId}.check`);
        const { checkId, expectedRef, result } = check;
        requireUniqueId(checkId, checkIds, `${caseId}.checkId`);
        const status = readStatus(result, ["match", "mismatch", "unknown"], `${caseId}.${checkId}.result`);
        if (status === "unknown" || !Object.hasOwn(check, "expected") || !hasText(expectedRef)
            || !Object.hasOwn(result, "actual") || !hasText(result.ref)) {
            allMatch = false;
            issues.push({ code: "CHECK_UNVERIFIED", checkId });
        } else if (status === "mismatch") {
            hasMismatch = true;
            allMatch = false;
            issues.push({ code: "CHECK_MISMATCH", checkId });
        }
    }

    let behavior = "INSUFFICIENT";
    if (gates.target === "verified" && gates.trigger === "verified") {
        if (hasMismatch) {
            behavior = "MISMATCH";
        } else if (allMatch) {
            behavior = "MATCH";
        }
    }

    let acceptance = "PENDING";
    if (gates.version === "verified" && behavior !== "INSUFFICIENT") {
        acceptance = behavior === "MATCH" ? "PASS" : "FAIL";
    }
    return { caseId, required, behavior, acceptance, issues };
}

function evaluateRun(run) {
    requireRecord(run, "run");
    if (!hasText(run.runId) || !Array.isArray(run.cases)) {
        throw new TypeError("run must declare a non-empty runId and a cases array");
    }
    const disposition = readStatus(run.disposition, ["not-required", "verified", "unknown"], "disposition");
    const dispositionReady = disposition === "not-required"
        || (disposition === "verified" && hasText(run.disposition.ref));
    const caseIds = new Set();
    const cases = run.cases.map(testCase => evaluateCase(testCase, caseIds));
    const requiredCases = cases.filter(testCase => testCase.required);
    const issues = [];
    if (!requiredCases.length) {
        issues.push({ code: "NO_REQUIRED_CASES" });
    }
    if (!dispositionReady) {
        issues.push({ code: "DISPOSITION_UNVERIFIED" });
    }

    let acceptance = "PENDING";
    if (requiredCases.some(testCase => testCase.acceptance === "FAIL")) {
        acceptance = "FAIL";
    } else if (!issues.length && requiredCases.every(testCase => testCase.acceptance === "PASS")) {
        acceptance = "PASS";
    }
    return { runId: run.runId, acceptance, issues, cases };
}

try {
    const run = JSON.parse(readFileSync(0, "utf8"));
    process.stdout.write(`${JSON.stringify(evaluateRun(run), null, 4)}\n`);
} catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
        throw error;
    }
    process.stderr.write(`Invalid verification record: ${error.message}\n`);
    process.exitCode = 2;
}
