import { useEffect, useRef, useState } from 'react';
import type { ActionResult, ProjectAction } from '../core/projectTools.ts';
import { api, ErrorLine, explain } from './shared.tsx';
import { CapabilitySettings } from './Capabilities.tsx';
import { QuoteButton } from './QuoteButton.tsx';
import { quoteText } from './messageQuote.ts';

const blank = { id: '', name: '', command: '' };

export function ActionSettings({ projectId }: { projectId: string }) {
  const [preview,show]=useState<import('../core/projectConfig.ts').ProjectConfig>();
  async function configure(apply:boolean){
    setBusy(true);setError('');
    try{
      if(apply&&preview){
        setActions(await api.importCommands(projectId,preview));
        localStorage.setItem('maestro.defaults.'+projectId,preview.agent+(preview.isolated?'@tree':''));
        show(undefined);
      }else show(await api.projectConfig(projectId));
    }catch(e){setError(explain(e));}finally{setBusy(false);}
  }
  const [actions, setActions] = useState<ProjectAction[]>([]);
  const [edit, setEdit] = useState<ProjectAction | null>(null);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api
      .projectActions(projectId)
      .then((rows) => active && setActions(rows))
      .catch((e) => active && setError(explain(e)));
    return () => {
      active = false;
    };
  }, [projectId]);
  async function save(remove = false) {
    if (!edit) return;
    setBusy(true);
    setError('');
    try {
      setActions(remove ? await api.deleteAction(projectId, edit.id) : await api.saveAction(projectId, edit));
      setEdit(null);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="project-tools">
      <summary>项目命令</summary>
      <button className="btn" disabled={busy||!!edit} onClick={()=>configure(false)}>读取 maestro.json</button>
      {preview&&<section><p>请核对新会话默认设置和命令。导入时不会运行命令。</p>
        <pre>{JSON.stringify(preview,null,2)}</pre>
        <button className="btn" onClick={()=>show(undefined)}>取消</button>
        <button className="btn primary" disabled={busy||!!edit} onClick={()=>configure(true)}>导入本机</button></section>}
      <div className="tool-buttons">
        {actions.map((action) => (
          <button className="btn" key={action.id} disabled={!!edit} onClick={() => setEdit(action)}>
            {action.name}
          </button>
        ))}
        <button className="btn small" disabled={!!edit} onClick={() => setEdit(blank)}>
          添加命令
        </button>
      </div>
      {!edit&&<CapabilitySettings key={projectId} projectId={projectId} choose={(name,command)=>setEdit({id:'',name,command})}/>}
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label>
            命令名称
            <input
              autoFocus
              required
              value={edit.name}
              maxLength={80}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            />
          </label>
          <label>
            Shell 命令
            <textarea
              required
              spellCheck={false}
              value={edit.command}
              maxLength={16000}
              onChange={(e) => setEdit({ ...edit, command: e.target.value })}
            />
          </label>
          <div className="tool-buttons">
            <button className="btn primary" disabled={busy}>
              保存命令
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>
              取消
            </button>
            {edit.id && (
              <button type="button" className="btn" disabled={busy} onClick={() => save(true)}>
                删除命令
              </button>
            )}
          </div>
        </form>
      )}
      <ErrorLine>{error}</ErrorLine>
    </details>
  );
}

export function ActionRunner({ id, projectId, cwd, attach }: {
  id: string; projectId: string; cwd: string; attach: (body: string) => void;
}) {
  const [actions, setActions] = useState<ProjectAction[]>([]),
    [choice, setChoice] = useState('');
  const [result, setResult] = useState<ActionResult | null>(null);
  const output = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    Promise.all([api.projectActions(projectId), api.actionResult(id)])
      .then(([items, state]) => {
        if (active) {
          setActions(items);
          setResult(state);
        }
      })
      .catch((e) => active && setError(explain(e)))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [id, projectId, reload]);
  useEffect(() => {
    if (!result?.running || loading) return;
    let active = true;
    const timer = setTimeout(
      () =>
        api
          .actionResult(id)
          .then((next) => {
            if (active) {
              setResult(next);
              setError('');
            }
          })
          .catch((e) => active && setError(explain(e))),
      1000,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, result, loading]);
  const selected = actions.find((action) => action.id === choice) || actions[0];
  async function run() {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      setResult(await api.runAction(id, selected.id));
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  const status = result?.running ? '正在运行' : result?.exitCode != null ? '退出码 ' + result.exitCode : '已中断，未返回退出码';
  return (
    <section className="project-tools">
      <p>
        执行目录 <code>{cwd}</code>
      </p>
      {loading ? (
        <p role="status">正在读取命令…</p>
      ) : selected ? (
        <>
          <label>
            项目命令
            <select value={selected.id} onChange={(e) => setChoice(e.target.value)}>
              {actions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <pre>{selected.command}</pre>
          <button className="btn primary" disabled={busy || result?.running} onClick={run}>
            运行命令
          </button>
        </>
      ) : (
        !error && <p>在「项目设置 → 项目命令」中添加要运行的命令。</p>
      )}
      {result && (
        <>
          <p role="status">
            {result.name} · {status}
          </p>
          <div ref={output}>
            <ErrorLine>{result.error}</ErrorLine>
            {result.output && (
              <pre className="command-output" tabIndex={0} aria-label="命令输出">
                {result.output}
              </pre>
            )}
          </div>
          {(result.output || result.error) && <QuoteButton source={output} label="命令输出"
            attach={text => attach(quoteText('项目命令 · ' + result.name + ' · ' + status, text))}/>}
        </>
      )}
      <ErrorLine>{error}</ErrorLine>
      {error && (
        <button className="btn" disabled={loading || busy} onClick={() => setReload((n) => n + 1)}>
          重新读取
        </button>
      )}
    </section>
  );
}
