#!/usr/bin/env node
import readline from 'node:readline';

let currentModel = 'mock-default';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method || !msg.id) return;
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'initialize') {
    send({ protocolVersion: 1, agentInfo: { name: 'Mock ACP', version: '1.0' } });
  } else if (msg.method === 'session/new') {
    send({
      sessionId: 'sess-' + Math.random().toString(36).slice(2, 8),
      models: { currentModelId: currentModel, availableModels: [{ modelId: 'm-good' }, { modelId: 'm-bad' }, { modelId: 'm-fallback' }] },
      configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }],
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'accept-edits' }] },
    });
  } else if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    if (currentModel === 'm-bad') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'model m-bad unavailable' } }) + '\n');
      return;
    }
    send({ models: { currentModelId: currentModel } });
  } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
    send({});
  } else if (msg.method === 'session/prompt') {
    const text = msg.params.prompt.map(b => b.type === 'text' ? b.text : '[IMAGE:' + b.mimeType + ']').join(' ');
    const reply = `AGY_MOCK[${currentModel}]: ${text}`;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }) + '\n');
    send({ stopReason: 'end_turn' });
  } else {
    send({});
  }
});
