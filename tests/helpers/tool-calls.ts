/**
 * Calls to the registered tools as a client makes them: through the input
 * schema, then the handler. The test file mocks `McpServer` so that it keeps
 * its registrations in `_tools`.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { z } from 'zod';

export interface Answer {
  /** True for a refusal by the schema or by the handler. */
  refused: boolean;
  text: string;
}

export function toolCalls(mcp: unknown) {
  /** Call a tool. A refusal is an answer, not an exception. */
  async function attempt(name: string, args: Record<string, unknown>): Promise<Answer> {
    const tool = (mcp as any).server._tools.get(name);
    if (!tool) throw new Error(`tool ${name} is not registered`);
    const parsed = z.object(tool.config.inputSchema).safeParse(args);
    if (!parsed.success) return { refused: true, text: JSON.stringify(parsed.error.issues) };
    const result = await tool.handler(parsed.data);
    return { refused: result.isError === true, text: result.content.map((block: any) => block.text).join('\n') };
  }

  /** Call a tool that must accept; a refusal fails the test with its reason. */
  async function ok(name: string, args: Record<string, unknown>): Promise<string> {
    const { refused, text } = await attempt(name, args);
    if (refused) throw new Error(`${name} refused: ${text}`);
    return text;
  }

  /** What `read_request` answers for a file. */
  const view = async (filePath: string): Promise<any> => JSON.parse(await ok('read_request', { filePath }));

  return { attempt, ok, view };
}
