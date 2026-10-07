import { HandlerData } from '@cards-ts/pocket-tcg/dist/game-handler.js';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { CardRepository } from '@cards-ts/pocket-tcg/dist/repository/card-repository.js';
import { InstancedFieldCard } from '@cards-ts/pocket-tcg/dist/repository/card-types.js';
import { EnergyDictionary } from '@cards-ts/pocket-tcg/dist/controllers/energy-controller.js';
import { ControllerState, HandlerChain } from '@cards-ts/core';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { GameSetup } from '@cards-ts/pocket-tcg/dist/game-setup.js';
import { gameFactory } from '@cards-ts/pocket-tcg/dist/game-factory.js';
import {
    EvolveResponseMessage,
    AttackResponseMessage,
    PlayCardResponseMessage,
    EndTurnResponseMessage,
    AttachEnergyResponseMessage,
    RetreatResponseMessage,
    UseAbilityResponseMessage,
    SelectTargetResponseMessage,
    SelectActiveCardResponseMessage,
    SetupCompleteResponseMessage,
    SelectCardResponseMessage,
    SelectEnergyResponseMessage,
    SelectChoiceResponseMessage,
} from '@cards-ts/pocket-tcg/dist/messages/response/index.js';
import { isPendingCardSelection, isPendingEnergySelection, isPendingChoiceSelection } from '@cards-ts/pocket-tcg/dist/effects/pending-selection-types.js';
import { getCurrentInstanceId, getCurrentTemplateId, getFieldInstanceId } from '@cards-ts/pocket-tcg/dist/utils/field-card-utils.js';
import { ActionsGenerator, DriverFactory, withDeepCopyWrapper } from '../../adapter-config.js';

/**
 * Pocket-TCG specific implementation of ActionsGenerator.
 * 
 * Generates all candidate actions for Pocket-TCG, including:
 * - Setup phase actions (SetupComplete)
 * - Main phase actions (creatures, evolutions, supporters, items, tools, abilities, retreats, energy, attacks)
 * - Special phase actions (target selection, select active card)
 * 
 * This class encapsulates all Pocket-TCG specific game logic and dependencies,
 * allowing the framework to be extended to other games by implementing
 * alternative ActionsGenerator implementations.
 */
export class PocketTCGActionsGenerator implements ActionsGenerator<ResponseMessage, Controllers> {
    constructor(private cardRepository: CardRepository) {}

    private readonly responseTypeGenerators: Record<ResponseMessage['type'], (handlerData: HandlerData, currentPlayer: number) => ResponseMessage[]> = {
        'setup-complete': (hd, cp) => this.generateSetupActions(hd, cp),
        'select-target-response': (hd) => this.generateTargetSelectionActions(hd),
        'select-active-card-response': (hd, cp) => this.generateSelectActiveCardActions(hd, cp),
        'play-card-response': (hd, cp) => [
            ...this.generateCreatureActions(hd, cp),
            ...this.generateEvolutionActions(hd, cp),
            ...this.generateSupporterActions(hd, cp),
            ...this.generateItemActions(hd, cp),
            ...this.generateToolActions(hd, cp),
            ...this.generateStadiumActions(hd, cp),
        ],
        'use-ability-response': (hd, cp) => this.generateAbilityActions(hd, cp),
        'retreat-response': (hd, cp) => this.generateRetreatActions(hd, cp),
        'attach-energy-response': (hd, cp) => this.generateEnergyActions(hd, cp),
        'attack-response': (hd, cp) => this.generateAttackActions(hd, cp),
        'end-turn-response': () => [ new EndTurnResponseMessage() ],
        'evolve-response': (hd, cp) => this.generateEvolutionActions(hd, cp),
        'use-stadium-response': () => [],
        'select-card-response': (hd) => this.generateSelectCardActions(hd),
        'select-energy-response': (hd) => this.generateSelectEnergyActions(hd),
        'select-choice-response': (hd) => this.generateSelectChoiceActions(hd),
    };

    generateCandidateActions(handlerData: HandlerData, currentPlayer: number, expectedResponseTypes: readonly (ResponseMessage['type'])[]): ResponseMessage[] {
        const setupState = handlerData.setup;
        const isPlayerReady = setupState.playersReady[currentPlayer];
        const isSetupComplete = setupState.playersReady.every(ready => ready);

        // Setup phase - only return setup or end-turn
        if (!isPlayerReady && !isSetupComplete) {
            if (expectedResponseTypes.includes('setup-complete')) {
                return this.responseTypeGenerators['setup-complete'](handlerData, currentPlayer);
            }
            return expectedResponseTypes.includes('end-turn-response') ? [ new EndTurnResponseMessage() ] : [];
        }

        // Priority phases: select-target, select-active-card (only if they have actions)
        if (expectedResponseTypes.includes('select-target-response')) {
            const targetActions = this.responseTypeGenerators['select-target-response'](handlerData, currentPlayer);
            if (targetActions.length > 0) {
                return targetActions;
            }
        }

        if (expectedResponseTypes.includes('select-active-card-response')) {
            const selectActiveActions = this.responseTypeGenerators['select-active-card-response'](handlerData, currentPlayer);
            if (selectActiveActions.length > 0) {
                return selectActiveActions;
            }
        }

        // Main phase - generate actions for requested types
        const actions: ResponseMessage[] = [];
        for (const responseType of expectedResponseTypes) {
            const generator = this.responseTypeGenerators[responseType];
            actions.push(...generator(handlerData, currentPlayer));
        }

        return actions;
    }

    private generateSetupActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const hand = handlerData.hand.hand;

        if (hand.length === 0) {
            return [];
        }

        // Only basic creatures can be selected during setup
        const basicCreatureCards = hand.filter(card => {
            if (card.type !== 'creature') {
                return false;
            }
            try {
                const creatureData = this.cardRepository.getCreature(card.templateId);
                return !creatureData.previousStageName;
            } catch {
                return false;
            }
        });

        if (basicCreatureCards.length === 0) {
            return [];
        }

        const actions: ResponseMessage[] = [];
        const creatureTemplateIds = basicCreatureCards.map(card => card.templateId);

        // Generate all valid setup actions:
        // 1. Each basic creature can be active
        // 2. Remaining basic creatures (up to 3) form bench (as a set, order doesn't matter)
        for (let activeIdx = 0; activeIdx < creatureTemplateIds.length; activeIdx++) {
            const activeCardId = creatureTemplateIds[activeIdx];
            const remainingCards = creatureTemplateIds.filter((templateId: string, idx: number) => idx !== activeIdx);

            // Generate all unique bench combinations (not permutations)
            const benchCombinations = this.generateBenchCombinations(remainingCards, Math.min(3, remainingCards.length));
            for (const benchCardIds of benchCombinations) {
                actions.push(new SetupCompleteResponseMessage(activeCardId, benchCardIds));
            }
        }

        return actions;
    }

    private generateBenchCombinations(cards: string[], maxBenchSize: number): string[][] {
        if (cards.length === 0) {
            return [[]];
        }

        const combinations: string[][] = [[]]; // Empty bench is valid

        // Generate all combinations of each size (1 to maxBenchSize)
        for (let size = 1; size <= Math.min(maxBenchSize, cards.length); size++) {
            const combosOfSize = this.generateCombinations(cards, size);
            combinations.push(...combosOfSize);
        }

        return combinations;
    }

    private generateCombinations(items: string[], size: number): string[][] {
        if (size === 0) {
            return [[]];
        }
        if (size === items.length) {
            return [ items ];
        }

        const combinations: string[][] = [];
        for (let i = 0; i <= items.length - size; i++) {
            const head = items[i];
            const tail = items.slice(i + 1);
            const subCombinations = this.generateCombinations(tail, size - 1);
            for (const subCombo of subCombinations) {
                combinations.push([ head, ...subCombo ]);
            }
        }
        return combinations;
    }

    private generateCreatureActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];
        const hand = handlerData.hand.hand;

        const benchSize = handlerData.field.creatures[currentPlayer].length;

        // Can only play creatures if bench has space (max 4 total: 1 active + 3 bench)
        if (benchSize >= 4) {
            return actions;
        }

        const creatureCards = hand.filter(card => card.type === 'creature');

        creatureCards.forEach(card => {
            const creatureData = this.cardRepository.getCreature(card.templateId);
            if (!creatureData.previousStageName) {
                actions.push(new PlayCardResponseMessage(card.templateId, 'creature'));
            }
        });

        return actions;
    }

    private generateEvolutionActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];
        const hand = handlerData.hand.hand;
        const creatures = handlerData.field.creatures[currentPlayer] ?? [];

        for (let position = 0; position < creatures.length; position++) {
            const creature = creatures[position];
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!creature) {
                continue;
            }

            const templateId = getCurrentTemplateId(creature);
            let creatureData;
            try {
                creatureData = this.cardRepository.getCreature(templateId);
            } catch {
                continue;
            }

            // getEvolutionsOf is a prebuilt O(1) reverse-evolution index -
            // avoids scanning every creature in the card database for every
            // candidate creature on every legal-action generation call, which
            // is a hot path during ISMCTS tree search.
            const possibleEvolutionIds = new Set<string>(this.cardRepository.getEvolutionsOf(creatureData.name));

            const evolutionCards = hand.filter(card => card.type === 'creature' && possibleEvolutionIds.has(card.templateId));
            evolutionCards.forEach(card => {
                actions.push(new EvolveResponseMessage(card.templateId, position));
            });
        }

        return actions;
    }

    private generateSupporterActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];

        // Can only play one supporter per turn
        if (handlerData.turnState.supporterPlayedThisTurn) {
            return actions;
        }

        const hand = handlerData.hand.hand;

        const supporterCards = hand.filter(card => card.type === 'supporter');
        supporterCards.forEach(card => {
            actions.push(new PlayCardResponseMessage(card.templateId, 'supporter'));
        });

        return actions;
    }

    private generateItemActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];
        const hand = handlerData.hand.hand;

        const itemCards = hand.filter(card => card.type === 'item');

        itemCards.forEach(card => {
            actions.push(new PlayCardResponseMessage(card.templateId, 'item'));
        });

        return actions;
    }

    private generateToolActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];
        const hand = handlerData.hand.hand;

        const toolCards = hand.filter(card => card.type === 'tool');
        const creatures = handlerData.field.creatures[currentPlayer];

        // Tools must be attached to creatures
        if (creatures.length === 0) {
            return actions;
        }

        toolCards.forEach(card => {
            creatures.forEach((creature, fieldIndex) => {
                actions.push(new PlayCardResponseMessage(card.templateId, 'tool', currentPlayer, fieldIndex));
            });
        });

        return actions;
    }

    private generateStadiumActions(handlerData: HandlerData, _currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];

        if (handlerData.turnState.stadiumPlayedThisTurn) {
            return actions;
        }

        const hand = handlerData.hand.hand;
        const stadiumCards = hand.filter(card => card.type === 'stadium');

        stadiumCards.forEach(card => {
            actions.push(new PlayCardResponseMessage(card.templateId, 'stadium'));
        });

        return actions;
    }

    private generateAbilityActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];
        const activeCreature = handlerData.field.creatures[currentPlayer][0];

        const activeTemplateId = getCurrentTemplateId(activeCreature);
        const activeInstanceId = getCurrentInstanceId(activeCreature);
        const creatureData = this.cardRepository.getCreature(activeTemplateId);
        if (!creatureData.ability) {
            return actions;
        }

        const ability = creatureData.ability;
        // Check if ability can be used (manual trigger and not used this turn)
        if (ability.trigger.type === 'manual') {
            const abilityKey = `${activeInstanceId}-0`;
            const usedThisTurn = handlerData.turnState.usedAbilitiesThisTurn.includes(abilityKey);
            if (!usedThisTurn) {
                actions.push(new UseAbilityResponseMessage(0));
            }
        }

        return actions;
    }

    private generateRetreatActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];

        // Check if already retreated this turn
        if (handlerData.turnState.retreatedThisTurn) {
            return actions;
        }

        const activeCreature = handlerData.field.creatures[currentPlayer][0];

        if (handlerData.field.creatures[currentPlayer].length <= 1) {
            return actions;
        }

        const activeTemplateId = getCurrentTemplateId(activeCreature);

        const activeFieldInstanceId = getFieldInstanceId(activeCreature);

        const creatureData = this.cardRepository.getCreature(activeTemplateId);

        const attachedEnergy = handlerData.energy.attachedEnergyByInstance[activeFieldInstanceId] as EnergyDictionary | undefined;

        const totalEnergy = Object.values(attachedEnergy ?? {}).reduce((sum: number, count: unknown) => sum + (typeof count === 'number' ? count : 0), 0);

        if (totalEnergy >= creatureData.retreatCost) {
            // Generate retreat actions for each bench creature (0-based bench indexing)
            const benchCount = handlerData.field.creatures[currentPlayer].length - 1; // Exclude active
            for (let benchIndex = 0; benchIndex < benchCount; benchIndex++) {
                actions.push(new RetreatResponseMessage(benchIndex));
            }
        }

        return actions;
    }

    private generateEnergyActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {

        // First turn restriction - can't attach energy on absolute first turn
        if (handlerData.energy.isAbsoluteFirstTurn) {
            return [];
        }

        // Check if energy is available in energy zone
        const currentEnergy = handlerData.energy.currentEnergy[currentPlayer];
        
        // No energy available if currentEnergy is null or undefined
        if (!currentEnergy) {
            return [];
        }

        // Need at least one creature to attach energy to
        if (handlerData.field.creatures[currentPlayer].length === 0) {
            return [];
        }

        const actions = handlerData.field.creatures[currentPlayer].map((_, index) => new AttachEnergyResponseMessage(index));
        return actions;
    }

    private generateAttackActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];

        /*
         * Only use the current player's creatures, not opponent's creatures visible in handlerData
         * handlerData.field.creatures may contain both players' creatures depending on information visibility
         * but we should only generate actions for currentPlayer's own creatures
         */
        const playerCreatures = handlerData.field.creatures[currentPlayer];
        if (playerCreatures.length === 0) {
            return actions; 
        }

        const opponentId = 1 - currentPlayer;
        const opponentCreatures = handlerData.field.creatures[opponentId];
        if (!opponentCreatures[0]) {
            return actions; 
        } // opponent has no active — attack would throw

        const activeCreature = playerCreatures[0];

        const templateId = getCurrentTemplateId(activeCreature);
        const creatureData = this.cardRepository.getCreature(templateId);

        // Generate attack actions for each attack on the creature
        for (let attackIndex = 0; attackIndex < creatureData.attacks.length; attackIndex++) {
            if (this.canAttack(handlerData, activeCreature, attackIndex)) {
                actions.push(new AttackResponseMessage(attackIndex));
            }
        }

        return actions;
    }

    private canAttack(handlerData: HandlerData, activeCard: InstancedFieldCard, attackIndex: number = 0): boolean {
        const templateId = getCurrentTemplateId(activeCard);
        const fieldInstanceId = getFieldInstanceId(activeCard);
        const creatureData = this.cardRepository.getCreature(templateId);
        const attack = creatureData.attacks[attackIndex];

        const attachedEnergy = handlerData.energy.attachedEnergyByInstance[fieldInstanceId] as EnergyDictionary | undefined;

        const totalEnergy = Object.values(attachedEnergy ?? {}).reduce((sum: number, count: unknown) => sum + (typeof count === 'number' ? count : 0), 0);

        for (const requirement of attack.energyRequirements) {
            if (requirement.type === 'any' || requirement.type === 'colorless') {
                if (totalEnergy < requirement.amount) {
                    return false;
                }
            } else {
                const energyCount = attachedEnergy?.[requirement.type as keyof typeof attachedEnergy];
                const typeCount = typeof energyCount === 'number' ? energyCount : 0;
                if (typeCount < requirement.amount) {
                    return false;
                }
            }
        }

        return true;
    }

    private generateTargetSelectionActions(handlerData: HandlerData): ResponseMessage[] {
        const pendingSelection = handlerData.turnState.pendingSelection;
        if (!pendingSelection) {
            return []; 
        }

        // Use pre-filtered availableTargets from pendingSelection so we only
        // generate actions for targets that the effect considers valid (e.g. bench-only for switch).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const availableTargets: Array<{ playerId: number; fieldIndex: number }> = (pendingSelection as any).availableTargets ?? [];

        if (availableTargets.length === 0) {
            return []; 
        }

        const count = pendingSelection.count || 1;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const allowRepeats: boolean = (pendingSelection as any).allowRepeats ?? false;
        const strippedTargets = availableTargets.map(t => ({ playerId: t.playerId, fieldIndex: t.fieldIndex }));

        if (count === 1) {
            return strippedTargets.map(t => new SelectTargetResponseMessage([ t ]));
        }

        const combinations = allowRepeats
            ? this.generateTargetCombinationsWithRepetition(strippedTargets, count)
            : this.generateTargetCombinations(strippedTargets, count);
        return combinations.map(combo => new SelectTargetResponseMessage(combo));
    }

    private generateTargetCombinations(targets: Array<{ playerId: number; fieldIndex: number }>, size: number): Array<Array<{ playerId: number; fieldIndex: number }>> {
        if (size === 0) {
            return [[]];
        }
        if (size === targets.length) {
            return [ targets ];
        }
        if (size > targets.length) {
            return []; // Not enough targets
        }

        const combinations: Array<Array<{ playerId: number; fieldIndex: number }>> = [];
        for (let i = 0; i <= targets.length - size; i++) {
            const head = targets[i];
            const tail = targets.slice(i + 1);
            const subCombinations = this.generateTargetCombinations(tail, size - 1);
            for (const subCombo of subCombinations) {
                combinations.push([ head, ...subCombo ]);
            }
        }
        return combinations;
    }

    /**
     * Generates combinations with replacement (multiset combinations) of `size` picks from `targets`,
     * where the same option may be chosen more than once and order doesn't matter. There are
     * C(targets.length + size - 1, size) such combinations. Used for "distribute N interchangeable
     * units across chosen targets in any combination" selections (e.g. splitting several energy
     * units across benched Pokemon, including stacking all of them on one).
     */
    private generateTargetCombinationsWithRepetition(targets: Array<{ playerId: number; fieldIndex: number }>, size: number): Array<Array<{ playerId: number; fieldIndex: number }>> {
        if (targets.length === 0) {
            return size === 0 ? [[]] : [];
        }
        if (size === 0) {
            return [[]];
        }

        const combinations: Array<Array<{ playerId: number; fieldIndex: number }>> = [];
        for (let i = 0; i < targets.length; i++) {
            // Allow index i to be reused (that's the "with replacement" part), but never go back
            // to an earlier index - that's what keeps order irrelevant and avoids duplicate multisets.
            const rest = targets.slice(i);
            const subCombinations = this.generateTargetCombinationsWithRepetition(rest, size - 1);
            for (const subCombo of subCombinations) {
                combinations.push([ targets[i], ...subCombo ]);
            }
        }
        return combinations;
    }

    private generateSelectActiveCardActions(handlerData: HandlerData, currentPlayer: number): ResponseMessage[] {
        const actions: ResponseMessage[] = [];

        /*
         * Generate SelectActiveCard actions for all bench cards.
         * Use currentPlayer which is extracted from the waiting state and represents the player
         * who is waiting to select a new active card.
         */
        
        const playerCards = handlerData.field.creatures[currentPlayer];
        if (playerCards.length < 2) {
            // Need at least 2 creatures: 1 active + 1 bench
            return actions;
        }

        /*
         * Generate actions for each bench card (skip index 0 which is active)
         * playerCards[0] = active, playerCards[1+] = bench
         * benchIndex 0 = first bench card = playerCards[1]
         */
        for (let fieldIndex = 1; fieldIndex < playerCards.length; fieldIndex++) {
            const benchIndex = fieldIndex - 1;
            const msg = new SelectActiveCardResponseMessage(benchIndex);
            actions.push(msg);
        }

        return actions;
    }

    private generateSelectCardActions(handlerData: HandlerData): ResponseMessage[] {
        const pending = handlerData.turnState.pendingSelection;
        if (!pending || !isPendingCardSelection(pending)) {
            return []; 
        }
        const count = pending.count;
        const cards = pending.availableCards;
        if (cards.length === 0) {
            return [];
        }
        const cardIds = cards.map(c => c.templateId);
        return this.generateCombinations(cardIds, count).map(combo => new SelectCardResponseMessage(combo));
    }

    private generateSelectEnergyActions(handlerData: HandlerData): ResponseMessage[] {
        const pending = handlerData.turnState.pendingSelection;
        if (!pending || !isPendingEnergySelection(pending)) {
            return [];
        }
        const count = pending.count;
        const options = pending.availableEnergy;
        if (options.length === 0) {
            return [];
        }
        /*
         * options entries are branched on (playerId, fieldIndex, energyType): creature-choice options
         * differ by (playerId, fieldIndex); type-choice options (e.g. picking which energy type to
         * take from the discard pile) can share the same (playerId, fieldIndex) and differ only by
         * energyType. Combination generation works by array position, not value equality, so
         * carrying the extra energyType field through doesn't affect how combinations are built.
         */
        const targets = options.map(o => ({ playerId: o.playerId, fieldIndex: o.fieldIndex, energyType: o.energyType }));
        return this.generateTargetCombinations(targets, count).map(combo => new SelectEnergyResponseMessage(combo));
    }

    private generateSelectChoiceActions(handlerData: HandlerData): ResponseMessage[] {
        const pending = handlerData.turnState.pendingSelection;
        if (!pending || !isPendingChoiceSelection(pending)) {
            return []; 
        }
        const choices = pending.choices;
        if (choices.length === 0) {
            return [];
        }
        // One action per choice so ISMCTS explores each branch
        return choices.map(c => new SelectChoiceResponseMessage([ c.value ]));
    }
}

/**
 * Pocket-TCG driver factory for validation and simulation.
 *
 * Creates a game driver instance for both action validation and MCTS simulation.
 * Handles Pocket-TCG specific setup and game factory instantiation.
 *
 * Returns both the defensively-copying `driverFactory` (the safe default -
 * clones its input state before building a driver, so callers can't
 * accidentally alias/mutate state they don't own) and the underlying
 * `rawDriverFactory` (no clone). The raw variant exists for call sites that
 * can prove the state they're passing in is already exclusively owned and
 * about to be discarded regardless (e.g. GameContext's constructor, when
 * fed a state produced by another GameContext's own getRawState() the
 * instant before that other GameContext goes out of scope) - see
 * GameContext's `ownsState` parameter.
 */
export function createPocketTCGDriverFactory(cardRepository: CardRepository): { driverFactory: DriverFactory<ResponseMessage, Controllers>; rawDriverFactory: DriverFactory<ResponseMessage, Controllers> } {
    // Compute once — these are static for the lifetime of the factory
    const factory = gameFactory(cardRepository);
    const params = new GameSetup().getDefaultParams();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Game framework internals
    const baseFactory: DriverFactory<ResponseMessage, Controllers> = (gameState: ControllerState<Controllers>, handlers: unknown[]): any => {
        
        // Use provided handlers or create no-op handlers
        const noOpHandler = () => ({
            handleAction: () => {},
            handleSelectActiveCard: () => {},
            handleSetup: () => {},
            handleEvolve: () => {},
            handleMessage: () => {},
        });
        
        // Framework type bridging - cast to any for HandlerChain creation
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const playersToUse: any = handlers.length > 0
            ? (handlers as any[]).map(h => new HandlerChain([ h ]))
            : [
                new HandlerChain([ noOpHandler() ]),
                new HandlerChain([ noOpHandler() ]),
            ];
        /* eslint-enable @typescript-eslint/no-explicit-any */
        
        // Pass empty player names array - framework doesn't strictly require them
        const frameworkDriver = factory.getGameDriver(playersToUse, params, [], gameState);
        
        return frameworkDriver;
    };
    
    // Wrap with automatic deep copy to prevent state mutations (the safe default)
    return { driverFactory: withDeepCopyWrapper(baseFactory), rawDriverFactory: baseFactory };
}

        
