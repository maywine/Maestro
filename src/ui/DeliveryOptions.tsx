import type {MRMetadata, ShipPolicy} from '../core/automation.ts';

export function MetadataFields({meta={},change}:{meta?:MRMetadata;change:(next:MRMetadata)=>void}){
  const patch=(delta:MRMetadata)=>change({...meta,...delta});
  return <fieldset className="verify-options">
    <legend>GitLab MR 属性（可选）</legend>
    <small>留空保留原设置。更新 MR 时会追加人员和标签。明确填写的标题、说明和里程碑会替换已有内容。</small>
    <label>MR 标题<input maxLength={240} value={meta.title||''} placeholder="新建时默认使用提交说明" onChange={e=>patch({title:e.target.value})}/></label>
    <label>说明<textarea maxLength={8000} value={meta.description||''} onChange={e=>patch({description:e.target.value})}/></label>
    <div className="fix-pair">
      <label>审阅人<input maxLength={500} value={meta.reviewers||''} onChange={e=>patch({reviewers:e.target.value})} placeholder="@me 或用户名"/></label>
      <label>负责人<input maxLength={500} value={meta.assignees||''} onChange={e=>patch({assignees:e.target.value})} placeholder="GitLab 用户名"/></label>
      <label>已有标签<input maxLength={500} value={meta.labels||''} onChange={e=>patch({labels:e.target.value})} placeholder="fix"/></label>
      <label>里程碑<input maxLength={240} value={meta.milestone||''} onChange={e=>patch({milestone:e.target.value})} placeholder="开放里程碑的完整名称"/></label>
    </div>
    <small>多个用户名或标签用英文逗号分隔。@me 表示开发机当前登录的 GitLab 用户。</small>
    <label className="lesson-option"><input type="checkbox" checked={!!meta.squash} onChange={e=>patch({squash:e.target.checked})}/>请求合并时压缩提交</label>
    <label className="lesson-option"><input type="checkbox" checked={!!meta.removeSource} onChange={e=>patch({removeSource:e.target.checked})}/>请求合并后删除源分支</label>
  </fieldset>;
}

export function DeliveryOptions({destination,policy,change}:{destination:ShipPolicy;policy?:ShipPolicy;change:(p?:ShipPolicy)=>void}){
  return <section className="verify-options">
    <label className="lesson-option"><input type="checkbox" checked={!!policy} onChange={e=>change(e.target.checked?destination:undefined)}/>通过后自动签署提交、推送 MR 并跟踪 CI</label>
    {policy&&<>
      <p>远端 {policy.repo} · 来源 {policy.branch}</p>
      <label>目标分支<input required maxLength={240} value={policy.target} readOnly={!!destination.target} onChange={e=>change({...policy,target:e.target.value})}/></label>
      <label>提交说明<input required maxLength={160} value={policy.title} onChange={e=>change({...policy,title:e.target.value})}/></label>
      <MetadataFields meta={policy.metadata} change={metadata=>change({...policy,metadata})}/>
      <label>Jenkins 任务地址（可选）<input type="url" value={policy.jenkins} onChange={e=>change({...policy,jenkins:e.target.value,trigger:false})}/></label>
      {policy.jenkins&&<label className="lesson-option"><input type="checkbox" checked={policy.trigger} onChange={e=>change({...policy,trigger:e.target.checked})}/>授权按本次提交触发 Jenkins</label>}
      <p className="ci-warning">请核对范围和远端属性。验收通过后将直接发布并跟踪检查。不会自动合并。远端发现新问题时等待决策。</p>
    </>}
  </section>;
}
