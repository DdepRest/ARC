import type { Stage1AutomationController } from './reactor-diagnostics-types';

let activeAutomationController: Stage1AutomationController | null = null;

/**
 * Registers the internal Stage1AutomationController instance.
 * Not exposed on `window`, keeping automated lifecycle & Render Lease isolated from DevTools.
 */
export function registerStage1AutomationController(
  controller: Stage1AutomationController | null
): void {
  activeAutomationController = controller;
}

/**
 * Retrieves the currently active internal Stage1AutomationController, or null if unmounted.
 */
export function getStage1AutomationController(): Stage1AutomationController | null {
  return activeAutomationController;
}
