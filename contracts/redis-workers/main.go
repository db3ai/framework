// Test-only peer for real Redis dispatch and one Go worker attempt.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/db3ai/framework-go/queue/redis"
)

// main runs a bounded operation in the contract runner's isolated namespace.
func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	url, prefix := os.Getenv("DB3_TEST_REDIS_URL"), os.Args[1]
	if !strings.HasPrefix(url, "redis://127.0.0.1:") || !strings.HasPrefix(prefix, "db3_queue_test_") {
		panic("expected local test broker and namespace")
	}
	driver, err := redis.Open(ctx, redis.Options{URL: url, Prefix: prefix})
	if err != nil {
		panic(err)
	}
	defer driver.Close()
	if len(os.Args) == 3 {
		payload := redis.Envelope{Job: "notes.preview", Data: json.RawMessage(os.Args[2]), MaxTries: 2}
		id, err := driver.Push(ctx, "notes", payload, 0, time.Time{})
		if err != nil {
			panic(err)
		}
		fmt.Println(id)
		return
	}
	options := redis.WorkerOptions{Selection: redis.Selection{Names: []string{"notes"}}}
	worker, err := redis.NewWorker(driver, options, map[string]redis.Handler{"notes.preview": preview})
	if err != nil {
		panic(err)
	}
	attempt, err := worker.RunOnce(ctx)
	if err != nil || attempt == nil {
		panic(fmt.Sprintf("expected one delivery, got %v (%v)", attempt, err))
	}
	fmt.Println(attempt.ID)
}

// preview records which worker handled the job and the exact input it received.
func preview(_ context.Context, job redis.Job) (redis.Result, error) {
	value, err := json.Marshal(map[string]any{"worker": "go", "input": job.Payload.Data})
	return redis.Result{Value: value, TTL: time.Minute}, err
}
