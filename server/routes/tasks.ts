import { Router } from 'express'
import { getDefaultDatabasePool } from '../db/pool'
import { asDatabaseUnavailable } from '../db/errors'
import { requireAuthenticatedPrincipal } from '../auth/authorization'
import { AgentRepository } from '../repositories/agents'
import { ExecutionEventRepository } from '../repositories/events'
import { PlanRepository } from '../repositories/plans'
import { TaskRepository } from '../repositories/tasks'
import type { DatabasePool, ExecutionEventRecord, TaskRecord } from '../repositories/types'
import { persistReconciliation } from '../services/reconciliation'
import { recordTaskEvent } from '../services/task-events'
import { transitionTask } from '../services/task-lifecycle'
import { ExecutionRequestRepository } from '../repositories/execution-requests'
import { validateIdentifier, validateTaskBody, validateTaskEventBody } from '../validation'
import { ConflictError, NotFoundError, ValidationError } from '../errors'

function serializeTask(task: TaskRecord) {
  return { ...task, budget: task.budget, estimated: task.estimated, currentSpend: task.currentSpend }
}
function serializeEvent(event: ExecutionEventRecord) {
  return { ...event, cost: event.cost }
}
function serializeReconciliation(record: { taskId: string; estimatedCost: string; budget: string; actualCost: string; variance: string | null; variancePct: string | null; completedAt: Date }) {
  return { ...record, estimatedCost: record.estimatedCost, budget: record.budget, actualCost: record.actualCost, variance: record.variance, variancePct: record.variancePct, completedAt: record.completedAt.toISOString() }
}

export function createTasksRouter(db?: DatabasePool) {
  const router = Router()
  router.get('/', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const agentId = req.query.agentId === undefined ? undefined : validateIdentifier(req.query.agentId, 'agentId')
      const tasks = await new TaskRepository(db ?? getDefaultDatabasePool()).listForUser(principal.userId, agentId)
      res.json({ tasks: tasks.map(serializeTask), total: tasks.length })
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.post('/', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const input = validateTaskBody(req.body)
      const pool = db ?? getDefaultDatabasePool()
      const agent = await new AgentRepository(pool).findByIdForUser(input.agentId, principal.userId)
      if (!agent) throw new NotFoundError('Agent not found.')
      if (input.planId) {
        const plan = await new PlanRepository(pool).findByIdForUser(input.planId, principal.userId)
        if (!plan || plan.agentId !== agent.id) throw new NotFoundError('Plan not found.')
      }
      if (input.spendingMode === 'guarded' && !input.planId) {
        throw new ValidationError('Guarded tasks require a planId: controlled payments are bound to a persisted plan.')
      }
      const task = await new TaskRepository(pool).createForUser(principal.userId, { agentId: agent.id, planId: input.planId ?? null, description: input.description, budget: input.budget, estimated: input.estimated, spendingMode: input.spendingMode })
      if (!task) throw new NotFoundError('Task could not be created.')
      res.status(201).json(serializeTask(task))
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.get('/:id', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const id = validateIdentifier(req.params.id, 'id')
      const pool = db ?? getDefaultDatabasePool()
      const task = await new TaskRepository(pool).findByIdForUser(id, principal.userId)
      if (!task) throw new NotFoundError('Task not found.')
      const events = await new ExecutionEventRepository(pool).listForTask(id, principal.userId)
      res.json({ ...serializeTask(task), events: events.map(serializeEvent) })
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.post('/:id/events', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const taskId = validateIdentifier(req.params.id, 'id')
      const input = validateTaskEventBody(req.body)
      const result = await recordTaskEvent(db ?? getDefaultDatabasePool(), { taskId, userId: principal.userId, event: { type: input.type, cost: input.cost ?? null, description: input.description ?? null, provider: input.provider ?? null, txHash: input.txHash ?? null, metadata: input.metadata ?? null, idempotencyKey: input.idempotencyKey ?? null, executionMode: input.executionMode ?? 'simulated' } })
      res.status(result.duplicate ? 200 : 201).json(serializeEvent(result.event))
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.patch('/:id/result', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const taskId = validateIdentifier(req.params.id, 'id')
      if (typeof req.body?.result !== 'string' || req.body.result.trim().length === 0 || req.body.result.length > 200_000) {
        throw new ValidationError('result must be a non-empty string of 200000 characters or fewer.')
      }
      const task = await new TaskRepository(db ?? getDefaultDatabasePool()).updateResultForUser(taskId, principal.userId, req.body.result)
      if (!task) throw new NotFoundError('Task not found.')
      res.json(serializeTask(task))
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  // Budget approval: the owner approves a guarded task's budget, which queues it
  // for agent execution (planned -> budgeted). The local task worker picks it up.
  router.post('/:id/approve', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const taskId = validateIdentifier(req.params.id, 'id')
      const pool = db ?? getDefaultDatabasePool()
      const task = await new TaskRepository(pool).findByIdForUser(taskId, principal.userId)
      if (!task) throw new NotFoundError('Task not found.')
      if (task.spendingMode !== 'guarded' || !task.planId) {
        throw new ConflictError('Only guarded tasks linked to a plan can be approved for agent execution.')
      }
      const plan = await new PlanRepository(pool).findByIdForUser(task.planId, principal.userId)
      if (!plan || plan.status !== 'approved') throw new ConflictError('The linked plan must be approved first.')
      if (task.lifecycleStatus !== 'planned') {
        throw new ConflictError(`The task is already ${task.lifecycleStatus}.`)
      }
      const result = await transitionTask(pool, {
        taskId, userId: principal.userId, to: 'budgeted',
        idempotencyKey: `approve:${taskId}`,
        event: { description: 'Budget approved by the task owner.', metadata: { budget: task.budget }, executionMode: 'simulated' },
      })
      res.json(serializeTask(result.task))
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.get('/:id/executions', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const taskId = validateIdentifier(req.params.id, 'id')
      const pool = db ?? getDefaultDatabasePool()
      const task = await new TaskRepository(pool).findByIdForUser(taskId, principal.userId)
      if (!task) throw new NotFoundError('Task not found.')
      const executions = await new ExecutionRequestRepository(pool).listForTaskForUser(taskId, principal.userId)
      res.json({
        executions: executions.map((record) => ({ ...record, createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString() })),
        total: executions.length,
      })
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  router.post('/:id/reconcile', async (req, res, next) => {
    try {
      const principal = requireAuthenticatedPrincipal(req.principal)
      const taskId = validateIdentifier(req.params.id, 'id')
      const pool = db ?? getDefaultDatabasePool()
      const task = await new TaskRepository(pool).findByIdForUser(taskId, principal.userId)
      if (!task) throw new NotFoundError('Task not found.')
      if (task.spendingMode === 'guarded' && (task.lifecycleStatus === 'budgeted' || task.lifecycleStatus === 'executing')) {
        throw new ConflictError('The guarded task is still running and cannot be reconciled yet.')
      }
      const record = await persistReconciliation(pool, { taskId, userId: principal.userId, estimatedCost: task.estimated ?? '0.000000', budget: task.budget, actualCost: task.currentSpend })
      if (task.lifecycleStatus === 'tracked') {
        await transitionTask(pool, {
          taskId, userId: principal.userId, to: 'reconciled',
          idempotencyKey: `reconcile:${taskId}`,
          event: { description: 'Planned vs actual reconciled.' },
        })
      }
      res.json(serializeReconciliation(record))
    } catch (error) { next(asDatabaseUnavailable(error)) }
  })
  return router
}
