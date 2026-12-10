import commands from './commands';
import { JsonRPC, RpcBatchCall, RpcBatchOptions, RpcBatchOutcome, RpcClientOptions } from './jsonrpc';

class RpcClient {
  private readonly rpc: JsonRPC;

  constructor(options?: RpcClientOptions) {
    this.rpc = new JsonRPC(options);
  }

  destroy(): void {
    this.rpc.destroy();
  }

  cmd(method: string, ...args: unknown[]): Promise<any>;
  cmd(calls: readonly RpcBatchCall[]): Promise<RpcBatchOutcome[]>;
  cmd(method: string | readonly RpcBatchCall[], ...args: unknown[]): Promise<any> {
    if (typeof method !== 'string') {
      return this.batch(method);
    }
    if (typeof args.at(-1) === 'function') {
      args.pop();
    }
    return this.rpc.call(method, args);
  }

  batch(calls: readonly RpcBatchCall[], options?: RpcBatchOptions): Promise<RpcBatchOutcome[]> {
    return this.rpc.call(calls, undefined, options);
  }
}

type CommandName = keyof typeof commands;
export type Client = RpcClient & Record<CommandName, (...args: unknown[]) => Promise<any>>;
export const Client = RpcClient as new (options?: RpcClientOptions) => Client;

const commandWrappers = RpcClient.prototype as Client;
for (const name of Object.keys(commands) as CommandName[]) {
  commandWrappers[name] = function (this: Client, ...args: unknown[]) {
    return this.cmd(commands[name], ...args);
  };
}
