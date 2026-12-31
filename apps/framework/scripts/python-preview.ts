/** The alpha has its own release line and a subset of the shared topic catalogue. */
export const pythonPreview = {
	version: '0.1.0a1',
	source: 'docs/EDITION.md',
	sha256: '9977a1a15a574772a3030d3c228b1c80a3f929bc790cf55e148d478cb855f2c7',
};

const version = pythonPreview.version;
const repository = 'https://github.com/db3ai/framework-python';
const wheel = repository + '/releases/download/v' + version + '/db3_framework-' + version + '-py3-none-any.whl';
const summaries = [
	'Run a Python job from TypeScript, Go, Rust or Python. This alpha covers Redis workers and local embeddings.',
	'Connect your application to the local Python service or submit a job over Redis.',
	'Index website passages for semantic search and keep job data portable.',
	'Receive completion notifications from Redis.',
	'Run standalone jobs with concurrent slots, retries and renewable leases.',
	'Choose where to run a Python worker and how to size it.',
	'Generate embeddings on your CPU and use them for semantic search and enquiry classification.',
	'Protect the local service and keep private information out of queued jobs.',
];

/** Adapt checkout instructions to the immutable public wheel while keeping the tagged guide intact. */
export function pythonSection(body: string, index: number) {
	let markdown = body.replaceAll('](../examples/', '](' + repository + '/blob/v' + version + '/examples/');
	if (index === 0) {
		markdown = [
			'### Choose your first example',
			'For a CPU-only demo without Redis, [run the AI Server](/framework/docs/python/' + version + '/ai). For a background worker, follow the Redis walkthrough below. Both examples install the [Python developer preview](' + repository + '/releases/tag/v' + version + ') from GitHub.',
			'### Run a Redis worker',
			markdown.slice(markdown.indexOf('A db3 application can dispatch'))
				.replace("python -m pip install '.[redis]'", "python -m pip install 'db3-framework[redis] @ " + wheel + "#sha256=af0dcd201c13e479c8d0f688d4519c363c5d364faeb893f117b71c9977afbccd'\ndb3-ai init my-worker\ncd my-worker"),
		].join('\n\n');
	}
	if (index === 6) {
		markdown = [
			'### Install the AI Server',
			'Use Python 3.12 on an ARM64 or x86-64 AVX2 computer with compatible wheels. This example uses a small quantised MiniLM model and eight synthetic website pages. It needs no Redis, GPU or hosted API key.',
			['```bash', 'python3.12 -m venv .venv', 'source .venv/bin/activate',
				"python -m pip install 'db3-framework[embeddings,server] @ " + wheel + "#sha256=af0dcd201c13e479c8d0f688d4519c363c5d364faeb893f117b71c9977afbccd'",
				'db3-ai init my-ai', 'cd my-ai', 'db3-ai prepare', 'db3-ai verify',
				'python examples/ai_server/benchmark.py --threads 2', '```'].join('\n'),
			'Preparation downloads about 23.5 MB from Hugging Face and verifies both files. The benchmark starts and stops a local server, runs five searches and reports latency and peak memory.',
			'### Search a website',
			'In the same shell, start the service and wait for the startup message.',
			['```bash', 'export DB3_AI_KEY="$(python -c \'import secrets; print(secrets.token_urlsafe(32))\')"',
				'db3-ai serve --idle-seconds 300 &', 'server_pid=$!', '```'].join('\n'),
			['```bash', 'python examples/ai_server/search.py "What would it cost to turn my attic into a bedroom?"',
				'python examples/ai_server/classify.py "I need a receipt for my payment"', 'kill "$server_pid"', 'unset DB3_AI_KEY', '```'].join('\n'),
			'Expect `/loft-conversions` first and `billing` for the enquiry. The search example uses SQLite. Keep a separate index per site and model. The loopback server supports authenticated `GET /v1/models` and `POST /v1/embeddings`. Chat generation is outside this preview.',
			'### Embed text in Python',
			markdown,
		].join('\n\n');
	}
	return { description: summaries[index]!, markdown: markdown.trim() };
}
