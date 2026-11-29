import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import S3, { testConfig } from "../../src/bucket/s3.js";

const workerCount = Number(process.env.S3_WORKERS ?? 10);
const operationsPerWorker = Number(
	process.env.S3_OPERATIONS_PER_WORKER ?? 1_000
);
if (!Number.isInteger(workerCount) || workerCount < 1)
	throw new TypeError("S3_WORKERS must be a positive integer");
if (!Number.isInteger(operationsPerWorker) || operationsPerWorker < 1)
	throw new TypeError("S3_OPERATIONS_PER_WORKER must be a positive integer");

const runId = randomUUID();
const workers = [];
let seedReady = 0;
let failure;

function startWorker(workerId) {
	const worker = new Worker(new URL("./s3-worker.mjs", import.meta.url), {
		workerData: { workerId, runId, count: operationsPerWorker }
	});
	let resolveReady;
	let rejectReady;
	let resolveDone;
	let rejectDone;
	const ready = new Promise((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const done = new Promise((resolve, reject) => {
		resolveDone = resolve;
		rejectDone = reject;
	});
	let finished = false;
	worker.on("message", (message) => {
		if (message.type === "ready") {
			seedReady++;
			console.log(`S3_WORKER_READY ${seedReady}/${workerCount}`);
			resolveReady(message);
		} else if (message.type === "done") {
			finished = true;
			resolveDone(message);
		} else if (message.type === "error") {
			finished = true;
			rejectReady(new Error(message.message));
			rejectDone(new Error(message.message));
		} else {
			const error = new Error("Unexpected S3 worker response");
			rejectReady(error);
			rejectDone(error);
		}
	});
	worker.on("error", (error) => {
		rejectReady(error);
		rejectDone(error);
	});
	worker.on("exit", (code) => {
		if (code !== 0 && !finished) {
			const error = new Error(
				`S3 worker ${workerId} exited with code ${code}`
			);
			rejectReady(error);
			rejectDone(error);
		}
	});
	return { worker, ready, done, workerId };
}

for (let workerId = 0; workerId < workerCount; workerId++)
	workers.push(startWorker(workerId));

let results = [];
let seedMs;
let measuredElapsedMs;
let cleanupOk = false;
try {
	const seedStart = performance.now();
	await Promise.all(workers.map(({ ready }) => ready));
	seedMs = performance.now() - seedStart;
	const measuredStart = performance.now();
	for (const { worker } of workers) worker.postMessage({ type: "start" });
	results = await Promise.all(workers.map(({ done }) => done));
	measuredElapsedMs = performance.now() - measuredStart;
	const totalGets = results.reduce(
		(sum, result) => sum + result.gets.completed,
		0
	);
	const totalPuts = results.reduce(
		(sum, result) => sum + result.puts.completed,
		0
	);
	const totalValidatedReads = results.reduce(
		(sum, result) => sum + result.validatedReads,
		0
	);
	const totalFailures = results.reduce(
		(sum, result) => sum + result.failures,
		0
	);
	console.log(
		`S3_WORKER_RUN_RESULT ${JSON.stringify({
			bucket: testConfig.bucket,
			workerThreads: workerCount,
			operationsPerWorker: operationsPerWorker,
			seedPuts: workerCount * operationsPerWorker,
			seedElapsedMs: Number(seedMs.toFixed(1)),
			measuredElapsedMs: Number(measuredElapsedMs.toFixed(1)),
			measuredGets: totalGets,
			measuredPuts: totalPuts,
			validatedReads: totalValidatedReads,
			getOpsPerSecond: Number(
				((totalGets / measuredElapsedMs) * 1000).toFixed(1)
			),
			putOpsPerSecond: Number(
				((totalPuts / measuredElapsedMs) * 1000).toFixed(1)
			),
			totalOpsPerSecond: Number(
				(((totalGets + totalPuts) / measuredElapsedMs) * 1000).toFixed(
					1
				)
			),
			validated:
				totalValidatedReads === workerCount * operationsPerWorker,
			failures: totalFailures,
			perWorker: results
		})}`
	);
} catch (error) {
	failure = error.message;
} finally {
	for (const { worker } of workers) await worker.terminate().catch(() => {});
	for (let workerId = 0; workerId < workerCount; workerId++) {
		const prefix = `w${String(workerId).padStart(2, "0")}/CoCreateDB/_worker-threads/${runId}/`;
		try {
			const storage = S3.init({
				...testConfig,
				prefix,
				concurrency: 16,
				clearConcurrency: 16,
				onError() {}
			});
			await storage.execute({ operation: "clear", kind: "directory" });
		} catch (error) {
			failure ??= `cleanup_failed_${error.status ?? "unknown"}_${error.code ?? "unknown"}`;
		}
	}
	cleanupOk = !failure;
}

console.log(
	`S3_WORKER_RUN_FINISHED ${JSON.stringify({
		cleanupOk,
		failure
	})}`
);
if (failure || !cleanupOk) process.exitCode = 1;
