import type {Agent} from './types.ts';
export interface StepInput {prompt:string;agent:Agent;depends:number[]}
export interface WorkflowInput {parallel:number;steps:StepInput[]}
export const labels={pending:'等待前置任务',running:'执行中',failed:'未完成',blocked:'前置任务未完成',completed:'已完成'};
export interface Workflow {id:string;done:boolean;steps:(StepInput&{session?:string;status:keyof typeof labels})[]}
