import { spawn } from 'node:child_process';
import { hostCommand } from './transport.ts';
import { quote } from './ssh.ts';
import type { ProjectInput } from './types.ts';

const bridge = String.raw`
import os,sys,pty,fcntl,select,termios,struct,json,signal
os.chdir(sys.argv[1])
os.environ['TERM']='xterm-256color'
pid,fd=pty.fork()
if pid==0:
    shell=os.environ.get('SHELL') or '/bin/sh'
    os.execv(shell,[shell,'-i'])
data=b''
try:
    while True:
        ready,_,_=select.select([0,fd],[],[])
        if fd in ready:
            chunk=os.read(fd,32768)
            if not chunk: break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
        if 0 in ready:
            chunk=os.read(0,65536)
            if not chunk: break
            data+=chunk
            while b'\n' in data:
                line,data=data.split(b'\n',1)
                msg=json.loads(line)
                if isinstance(msg,str):
                    text=msg.encode()
                    while text:
                        text=text[os.write(fd,text):]
                else:
                    fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',msg[1],msg[0],0,0))
except OSError as error:
    if error.errno!=5: raise
finally:
    os.close(fd)
    try: os.kill(pid,signal.SIGHUP)
    except ProcessLookupError: pass
    os.waitpid(pid,0)
`;

export function openPty(project:ProjectInput) {
  return spawn(...hostCommand(project.target,'exec python3 -c '+quote(bridge)+' '+quote(project.cwd)),{windowsHide:true});
}
