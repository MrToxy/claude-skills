export const logger = {
  info: (msg: string, data: Record<string, unknown> = {}): void => {
    process.stdout.write(`${JSON.stringify({ level: 'info', msg, ...data })}\n`);
  },
};
