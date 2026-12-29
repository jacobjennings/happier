

export type NavigationPlacementTranslation = Readonly<{
    customize: string; title: string; description: string;
    pinned: string; overflow: string; hidden: string; reset: string;
    appRail: string; sessionRail: string; workspaceRail: string; sessionTabBar: string; phoneLauncher: string;
    composer: string;
    composerDescription: string; shown: string; inPlus: string; customizeComposer: string;
    inField: string; alwaysReachable: string; stopNote: string; pendingNote: string; menuOnly: string; preview: string;
    linkedFiles: string; attachmentsUnavailable: string;
    contextSession: string; contextNewSession: string; contextWorkflow: string; contextDiscussion: string;
    workflowStepTargets: string;
    workflowRunTarget: string;
}>;


export const navigationPlacementTranslationsEnglish = { en: { customize: 'Customize…', title: 'Navigation', description: 'Choose what stays visible, goes in More, or is hidden. Drag to reorder. Saved on this device.', pinned: 'Pinned', overflow: 'More', hidden: 'Hidden', reset: 'Reset', appRail: 'Left rail', sessionRail: 'Session rail', workspaceRail: 'Workspace rail', sessionTabBar: 'Phone tab bar', phoneLauncher: 'Phone shortcuts', composer: 'Composer', composerDescription: 'Choose what stays in the row, goes in + or is hidden. Drag to reorder. Saved on this device.', shown: 'Shown', inPlus: 'In +', customizeComposer: 'Customize composer…', inField: 'In the field', alwaysReachable: 'Always reachable', stopNote: 'Shown while a turn runs', pendingNote: 'In the row while it needs you', menuOnly: 'Opens from +', preview: 'Preview', linkedFiles: "Link a file", attachmentsUnavailable: "Attachment uploads aren’t available on this Home or build.", contextSession: "Session", contextNewSession: "New session", contextWorkflow: "Workflow", contextDiscussion: "Discussion", workflowStepTargets: "Step targets", workflowRunTarget: "Run target" } } satisfies Pick<Record<string, NavigationPlacementTranslation>, "en">;
