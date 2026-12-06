export abstract class WorkflowEntrypoint<Env = unknown> {
  protected env!: Env;
}
export abstract class DurableObject {}
