export function startModelStream(response, { id, model }) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  function write(delta, finish_reason = null) {
    response.write(`data: ${JSON.stringify({
      id, model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
  }
  write({ role: "assistant" });
  return {
    write,
    finish(reason = "stop", usage) {
      write({}, reason);
      if (usage) response.write(`data: ${JSON.stringify({ id, model, created: 1, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
    },
  };
}

export function modelReply(response, request, message, { id, model, usage }) {
  const reason = message.tool_calls ? "tool_calls" : "stop";
  if (request.stream) {
    const stream = startModelStream(response, { id, model });
    if (message.content) stream.write({ content: message.content });
    if (message.tool_calls) stream.write({ tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) });
    stream.finish(reason);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    id, model, created: 1, object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: reason }], usage,
  }));
}
