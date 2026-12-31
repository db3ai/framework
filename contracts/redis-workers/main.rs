//! Test-only peer for real Redis dispatch and one Rust worker attempt.
use std::{env, sync::Arc, time::Duration};

use db3_app::queue::redis_backend::{
	Completion, Envelope, Outcome, RedisQueueDriver, RedisQueueOptions, RedisWorker, Selection,
	WorkerOptions,
};
use db3_app::queue::{Cancellation, ProcessStatus};
use serde_json::json;

/// Executes one operation in the namespace supplied by the local contract runner.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	let prefix = env::args().nth(1).ok_or("missing test namespace")?;
	let url = env::var("DB3_TEST_REDIS_URL")?;
	assert!(url.starts_with("redis://127.0.0.1:") && prefix.starts_with("db3_queue_test_"));
	let driver = Arc::new(RedisQueueDriver::connect(&url, &prefix, RedisQueueOptions::default()).await?);
	if let Some(data) = env::args().nth(2) {
		let payload = Envelope::new("notes.preview", serde_json::from_str(&data)?, 2)?;
		println!("{}", driver.push("notes", &payload, Duration::ZERO, None).await?);
	} else {
		let mut worker = RedisWorker::new(driver, WorkerOptions {
			selection: Selection { names: vec!["notes".into()], ..Default::default() },
			..Default::default()
		})?;
		worker.register("notes.preview", |job| async move {
			Outcome::Success(Some(Completion {
				value: json!({"worker": "rust", "input": job.payload().value()["data"]}),
				ttl: Duration::from_secs(60),
			}))
		})?;
		let attempt = worker.run_once(&Cancellation::new()).await?.ok_or("empty queue")?;
		assert_eq!(attempt.status, ProcessStatus::Succeeded);
		println!("{}", attempt.id);
	}
	Ok(())
}
