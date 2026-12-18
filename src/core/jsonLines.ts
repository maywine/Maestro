import { Transform, type Readable } from 'node:stream';

export function jsonLines(input: Readable) {
  let pending = '';
  return input.setEncoding('utf8').pipe(new Transform({
    decodeStrings: false,
    readableObjectMode: true,
    transform(chunk: string, encoding, done) {
      const lines = chunk.split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      for (const line of lines) this.push(line.endsWith('\r') ? line.slice(0, -1) : line);
      done();
    },
    flush(done) {
      if (pending) this.push(pending);
      done();
    },
  }));
}
