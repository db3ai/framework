# Local AI Server

The local AI Server runs in Python only. Use the Python developer preview to install the model, start the server and try a website search on your CPU.

## Connect an application

Keep the model in the Python process. A server application on the same host can send text to its authenticated loopback endpoint for embeddings. Keep the service key on the server. For background work, the Python worker also accepts embedding jobs over Redis.

[Open the Python walkthrough](/framework/docs/python/0.1.0a1/ai-server) · [Embeddings](/framework/docs/ai-embeddings)
