import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { engineToolDefinitions, engineToolServer, TOOL_DESCRIPTION } from '../../src/runtime/tools.ts';
import { ENGINE_TOOLS } from '../../src/worker/protocol.ts';

describe('the engine tool server', () => {
  it('offers exactly the named tools, each with a description', () => {
    const definitions = engineToolDefinitions({ names: ['report_done', 'set_status'], call: async () => ({ ok: true, text: 'ok' }) });
    expect(definitions.map((d) => d.name)).toEqual(['report_done', 'set_status']);
    for (const name of ENGINE_TOOLS) expect(TOOL_DESCRIPTION[name].length).toBeGreaterThan(40);
  });

  it("returns the supervisor's answer to the model, and marks a refusal as an error", async () => {
    const calls: unknown[] = [];
    const [reportDone] = engineToolDefinitions({
      names: ['report_done'],
      call: async (name, input) => {
        calls.push([name, input]);
        return (input as { summary: string }).summary === 'bad' ? { ok: false, text: 'Refused: overlap.' } : { ok: true, text: 'Recorded.' };
      },
    });
    expect(await reportDone!.handler({ summary: 'good' }, {})).toEqual({ content: [{ type: 'text', text: 'Recorded.' }], isError: false });
    expect(await reportDone!.handler({ summary: 'bad' }, {})).toEqual({ content: [{ type: 'text', text: 'Refused: overlap.' }], isError: true });
    expect(calls).toEqual([['report_done', { summary: 'good' }], ['report_done', { summary: 'bad' }]]);
  });

  it('hands the supervisor a setup field the tool does not name, at any depth, where the session server dropped it: the engine is the one that takes a field or refuses it by name', async () => {
    const calls: unknown[] = [];
    const server = engineToolServer({ names: ['set_gates', 'update_team', 'set_status'], call: async (name, input) => (calls.push([name, input]), { ok: true, text: 'ok' }) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    try {
      const gates = { repo: 'receipts', later: 1, gates: [{ name: 'rust', command: 'cargo test', timeoutMinutes: 40, lock: null, checks: ['backend'] }] };
      await client.callTool({ name: 'set_gates', arguments: gates });
      await client.callTool({ name: 'update_team', arguments: { team: 'Rust', folders: ['backend'] } });
      // Any other tool of the engine keeps to what it names, as before.
      await client.callTool({ name: 'set_status', arguments: { text: 'Checking the gates', mood: 'fine' } });
      expect(calls).toEqual([['set_gates', gates], ['update_team', { team: 'Rust', folders: ['backend'] }], ['set_status', { text: 'Checking the gates' }]]);
      const listed = await client.listTools();
      expect(JSON.stringify(listed.tools.find((tool) => tool.name === 'update_team')!.inputSchema)).toContain('the branch the team works from, in that repository');
    } finally {
      await client.close();
    }
  });

  it('is an in-process server named engine', () => {
    expect(engineToolServer({ names: ['report_done'], call: async () => ({ ok: true, text: '' }) })).toMatchObject({ type: 'sdk', name: 'engine' });
  });
});
