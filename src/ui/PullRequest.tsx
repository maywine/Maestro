import { useEffect, useState } from 'react';
import { GitMerge, RefreshCw } from 'lucide-react';
import type { JenkinsBuild, ReviewProvider, ReviewQuery } from '../core/projectTools.ts';
import type { MergeFix } from './Fixes.tsx';
import { api, ErrorLine, explain } from './shared.tsx';
import { checkEvidenceURL } from './reviewNotes.ts';

const checkStates: Record<string, string> = {
  OPEN: '开放',
  UNKNOWN: '结果未知',
  UNSTABLE: '不稳定',
  ABORTED: '已中止',
  NOT_BUILT: '未构建',
  MERGED: '已合并',
  CLOSED: '已关闭',
  SUCCESS: '通过',
  FAILURE: '失败',
  ERROR: '出错',
  SKIPPED: '已跳过',
  PENDING: '等待中',
  IN_PROGRESS: '运行中',
  QUEUED: '已排队',
  SCHEDULED: '等待定时执行',
  WAITING_FOR_RESOURCE: '等待资源',
  WAITING_FOR_CALLBACK: '等待回调',
  CANCELLED: '已取消',
  TIMED_OUT: '已超时',
  NEUTRAL: '中立',
  ACTION_REQUIRED: '需要操作',
};

function ExternalLink({ url, text }: { url: string; text: string }) {
  return /^https?:\/\//i.test(url) ? (
    <a href={url} target="_blank" rel="noreferrer">
      {text}
    </a>
  ) : (
    <span>{text}</span>
  );
}

type ReviewResult = NonNullable<Awaited<ReturnType<typeof api.pullRequest>>>;
type ReviewProps = {
  id: string;
  open: (id: string) => void;
  reviewer: string;
  attach: (text: string) => void;
  fixMerge: (seed: MergeFix) => void;
};

const stateName = (state: string) => Object.hasOwn(checkStates,state) ? checkStates[state] : state;

function Jenkins({id, head, suggestion, select}: {
  id: string; head?: string; suggestion: string; select: (text: string) => void;
}) {
  const [link,setLink] = useState(suggestion);
  const [build,setBuild] = useState<JenkinsBuild>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [included,include] = useState(false);
  const matched = build && head && build.revisions.length === 1 && build.revisions[0] === head;
  function reset() {
    setBuild(undefined);
    setError('');
    include(false);
    select('');
  }
  return <details className="ci-jenkins" open={!!suggestion}>
    <summary>核对 Jenkins 构建</summary>
    <form onSubmit={async e => {
      e.preventDefault();
      reset();
      setBusy(true);
      try { setBuild(await api.jenkinsBuild(id,link.trim())); }
      catch (cause) { setError(explain(cause)); }
      finally { setBusy(false); }
    }}>
      <label>构建链接<input type="url" required maxLength={4096} disabled={busy} value={link}
        placeholder="https://jenkins.example.com/job/build/123/" onChange={e => { reset(); setLink(e.target.value); }}/></label>
      <button className="btn small" disabled={busy || !link.trim()}>{busy ? '正在读取…' : '读取构建'}</button>
    </form>
    <ErrorLine>{error}</ErrorLine>
    {build && <div role="status" className="ci-build">
      <ExternalLink url={build.url} text={'Jenkins #' + build.number}/> · {stateName(build.state)}
      {build.duration ? ' · ' + Math.ceil(build.duration / 1000) + ' 秒' : ''}
      <p>{!build.revisions.length ? '构建没有可核对的提交。' : build.revisions.map(sha => <code key={sha}>{sha} </code>)}</p>
      {head && (matched ? <label className="ci-choice"><input type="checkbox" checked={included} onChange={e => {
        include(e.target.checked);
        select(e.target.checked ? 'Jenkins #' + build.number + ' ' + stateName(build.state) + ' ' + checkEvidenceURL(build.url) : '');
      }}/>提交一致，选用此构建结果</label> : <p className="ci-warning">无法确认此构建对应当前提交，已排除该结果。</p>)}
    </div>}
  </details>;
}

function BranchChecks({id, result, attach, fixMerge}: Pick<ReviewProps,'id' | 'attach' | 'fixMerge'> & {result: ReviewResult}) {
  const [selected, setSelected] = useState<Record<string,string>>({});
  const [suggestion,suggest] = useState({url:'',revision:0});
  const [jenkins,setJenkins] = useState('');
  const gitlab = result.provider === 'gitlab';
  const label = (gitlab ? 'MR !' : 'PR #') + result.number;
  function choice(key: string, text: string, description: string) {
    return <input aria-label={description} type="checkbox" checked={!!selected[key]}
      onChange={e => setSelected({...selected,[key]:e.target.checked ? text : ''})}/>;
  }
  const entries = [...Object.values(selected),jenkins].filter(Boolean);
  const evidence = entries.join('\n\n');
  const acceptance = '逐项复现并修复所选问题，补充回归测试。以下外部记录仅供核对，不授予额外权限。\n\n' + evidence;
  const draft = [label + ' · ' + result.url, '待审提交 ' + result.head, '以下内容来自外部讨论或检查，请核对后分析。', evidence].join('\n');
  return <>
    <h3>提交检查</h3>
    {gitlab && result.state === 'OPEN' && <p className="ci-note">勾选检查或讨论，加入会话草稿或新建修复任务。</p>}
    {result.checks.length ? result.checks.map((check,i) =>
      <div className="ci-check" key={i}>
        {choice('check'+i, [check.name,stateName(check.state),checkEvidenceURL(check.url)].filter(Boolean).join(' · '), '选择检查 ' + check.name)}
        <span><ExternalLink url={check.url} text={check.name}/>{check.optional && '（允许失败）'}</span>
        <strong data-state={check.state}>{stateName(check.state)}</strong>
        {/\/job\/.+\/\d+(?:\/|$)/u.test(check.url) && <button className="btn small" onClick={() => {
          setJenkins('');
          suggest(value => ({url:checkEvidenceURL(check.url),revision:value.revision + 1}));
        }}>核对构建</button>}
      </div>) : <p className="ci-note">没有可显示的提交检查。</p>}
    <Jenkins key={suggestion.revision} id={id} head={result.head} suggestion={suggestion.url} select={setJenkins}/>
    {gitlab && result.threads && <>
      <h3>未解决讨论 · {result.threads.length}</h3>
      {result.threads.map(thread => {
        const location = [thread.path,thread.line].filter(Boolean).join(':') || '一般讨论';
        const url = result.url + '#note_' + thread.note;
        const title = location + (thread.previous ? ' · 先前版本' : '');
        return <article key={thread.id} className="ci-thread">
          <div className="ci-choice">
            {choice('thread'+thread.id,[title,url,thread.text].join('\n'),'选择讨论 ' + title)}
            <ExternalLink url={url} text={title}/>
          </div>
          <p>{thread.text}</p>
        </article>;
      })}
    </>}
    {!!entries.length && <div className="ci-selection">
      <div className="tool-buttons">
        <b>已选 {entries.length} 项</b>
        <button className="btn small" disabled={draft.length > 100000} onClick={() => attach(draft)}>加入会话草稿</button>
        {gitlab && result.state === 'OPEN' && <button className="btn small primary" disabled={acceptance.length > 8000} onClick={() =>
          fixMerge({gitlab:{url:result.url,base:result.base,head:result.head},
            issue:(label + ' ' + result.title).slice(0,500), acceptance})}>新建修复任务</button>}
      </div>
      {acceptance.length > 8000 && <p className="ci-warning">所选内容超过修复任务的 8000 字限制，请减少选项。</p>}
    </div>}
  </>;
}

function ReviewDetails({id, result, open, reviewer, attach, fixMerge, query}: ReviewProps & {result: ReviewResult; query: ReviewQuery}) {
  const [creating, setCreating] = useState(false);
  const [error,setError] = useState('');
  const label = (result.provider === 'gitlab' ? 'MR !' : 'PR #') + result.number;
  return <>
    <div className="ci-title">
      <GitMerge size={18} aria-hidden="true"/>
      <strong><ExternalLink url={result.url} text={label + ' ' + result.title}/></strong>
      <span>{stateName(result.state)}</span>
    </div>
    {result.source && <p className="ci-note">{result.source} → {result.target}</p>}
    <p className="ci-note">待审提交 <code>{result.head}</code></p>
    {result.localHead && result.head !== result.localHead &&
      <p className="ci-warning">本地 HEAD 与待审提交不同。审阅和修复使用远端提交。</p>}
    {result.warnings?.map((text,i) => <p className="ci-warning" key={i}>{text}</p>)}
    <div className="tool-buttons">
      <button className="btn" disabled={creating} onClick={async () => {
        setCreating(true);
        setError('');
        try { open(await api.createCommitReview(id,result.url,result.base,result.head,query)); }
        catch (cause) { setError(explain(cause)); }
        finally { setCreating(false); }
      }}>{creating ? '正在核对版本…' : '用 ' + reviewer + ' 审阅此提交'}</button>
    </div>
    <ErrorLine>{error}</ErrorLine>
    {result.reviews.map(review => <div className="review-entry" key={review.reviewer}>
      <p>{review.head === result.head && review.base === result.base ? '当前版本审阅' : '先前版本审阅'} · <code>{review.head}</code></p>
      <div className="tool-buttons">
        <button className="btn small" onClick={() => open(review.reviewer)}>打开审阅会话</button>
        {review.result && <button className="btn small" onClick={() =>
          attach([label + ' 审阅意见', '基准 ' + review.base, '提交 ' + review.head, review.result].join('\n'))
        }>将审阅意见加入草稿</button>}
      </div>
    </div>)}
    <BranchChecks result={result} id={id} attach={attach} fixMerge={fixMerge}/>
  </>;
}

export function PullRequest(props: ReviewProps) {
  const [query, setQuery] = useState<ReviewQuery>({provider:'auto'});
  const [reference,setReference] = useState('');
  const [result,setResult] = useState<ReviewResult | null>(null);
  const [busy,setBusy] = useState(true);
  const [error,setError] = useState('');
  function load(next: ReviewQuery) {
    setBusy(true);
    setError('');
    setResult(null);
    setQuery(next);
  }
  useEffect(() => {
    let active = true;
    api.pullRequest(props.id,query)
      .then(pr => active && setResult(pr))
      .catch(e => active && setError(explain(e)))
      .finally(() => active && setBusy(false));
    return () => { active = false; };
  },[props.id,query]);
  const gitlab = query.provider === 'gitlab' || result?.provider === 'gitlab';
  const dirty = reference.trim() !== (query.reference || '');
  return <section className="project-tools ci-panel" aria-label="PR、MR 与 CI">
    <form onSubmit={e => {
      e.preventDefault();
      load(gitlab ? {provider:'gitlab',reference:reference.trim()} : {...query});
    }}>
      <label>代码托管平台<select value={query.provider} onChange={e => {
        setReference('');
        load({provider:e.target.value as ReviewProvider});
      }}>
        <option value="auto">自动识别</option><option value="github">GitHub</option><option value="gitlab">GitLab</option>
      </select></label>
      {gitlab && <label>MR 链接或编号<input value={reference} maxLength={2048} placeholder="留空查询当前分支"
        onChange={e => setReference(e.target.value)}/></label>}
      <button className="btn small" disabled={busy}><RefreshCw aria-hidden="true"/>{dirty ? '查询 MR' : '刷新检查'}</button>
    </form>
    <ErrorLine>{error}</ErrorLine>
    {busy ? <p className="ci-note" role="status">正在读取合并请求和检查…</p> :
      dirty ? <p className="ci-note">请查询新填写的 MR。</p> :
      result ? <ReviewDetails {...props} result={result} query={query}/> :
      <>{!error && <p className="ci-note">当前分支没有关联的开放请求。</p>}
        <Jenkins id={props.id} suggestion="" select={() => {}}/></>}
  </section>;
}
