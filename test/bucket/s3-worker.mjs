import { parentPort, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import S3, { testConfig } from "../../src/bucket/s3.js";

const { workerId, runId, count } = workerData;
const prefix = `w${String(workerId).padStart(2, "0")}/CoCreateDB/_worker-threads/${runId}/`;
let phase = "seed";
const metrics = {
	PUT: [],
	GET: [],
	statuses: { PUT: {}, GET: {} },
	failures: 0
};
const fetch = async (input, init = {}) => {
	const method = (init.method ?? "GET").toUpperCase();
	const start = performance.now();
	try {
		const response = await globalThis.fetch(input, init);
		if (phase === "measured" && (method === "PUT" || method === "GET")) {
			const record = () =>
				metrics[method].push(performance.now() - start);
			const statuses = metrics.statuses[method];
			statuses[response.status] = (statuses[response.status] ?? 0) + 1;
			if (!response.ok) metrics.failures++;
			if (method === "GET" && response.ok) {
				const readText = response.text.bind(response);
				response.text = async () => {
					const body = await readText();
					record();
					return body;
				};
			} else record();
		}
		return response;
	} catch (error) {
		if (phase === "measured") metrics.failures++;
		throw error;
	}
};
const storage = S3.init({
	...testConfig,
	prefix,
	concurrency: 16,
	fetch,
	onError() {}
});
const valueFor = (index, kind) =>
	JSON.stringify({ workerId, index, runId, kind });

function summarize(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const percentile = (fraction) =>
		Number(
			(
				sorted[
					Math.min(
						sorted.length - 1,
						Math.ceil(sorted.length * fraction) - 1
					)
				] ?? 0
			).toFixed(1)
		);
	return {
		completed: values.length,
		latencyMs: {
			p50: percentile(0.5),
			p95: percentile(0.95),
			p99: percentile(0.99)
		}
	};
}

try {
	const seedStart = performance.now();
	for (let index = 0; index < count; index++) {
		storage.execute({
			operation: "write",
			kind: "file",
			path: `seed-${String(index).padStart(5, "0")}.json`,
			data: valueFor(index, "seed")
		});
	}
	await storage.idle();
	const seedMs = performance.now() - seedStart;
	parentPort.postMessage({ type: "ready", workerId, seedMs });

	await new Promise((resolve, reject) => {
		parentPort.once("message", (message) => {
			if (message?.type === "start") resolve();
			else reject(new Error("Unexpected worker message"));
		});
	});

	phase = "measured";
	const start = performance.now();
	const writes = (async () => {
		for (let index = 0; index < count; index++) {
			storage.execute({
				operation: "write",
				kind: "file",
				path: `write-${String(index).padStart(5, "0")}.json`,
				data: valueFor(index, "write")
			});
		}
		await storage.idle();
	})();
	let validatedReads = 0;
	const reads = (async () => {
		let next = 0;
		const readers = Array.from({ length: 16 }, async () => {
			for (;;) {
				const index = next++;
				if (index >= count) return;
				const value = await storage.execute({
					operation: "read",
					kind: "file",
					path: `seed-${String(index).padStart(5, "0")}.json`
				});
				if (value === valueFor(index, "seed")) validatedReads++;
			}
		});
		await Promise.all(readers);
	})();
	await Promise.all([writes, reads]);
	const elapsedMs = performance.now() - start;
	parentPort.postMessage({
		type: "done",
		workerId,
		elapsedMs,
		validatedReads,
		puts: summarize(metrics.PUT),
		gets: summarize(metrics.GET),
		failures: metrics.failures,
		statuses: metrics.statuses
	});
} catch (error) {
	parentPort.postMessage({
		type: "error",
		workerId,
		message: `worker_failed_${error.status ?? "unknown"}_${error.code ?? "unknown"}`
	});
}

parentPort.close();
