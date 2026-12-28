import { expect } from 'chai';
import { ControllerUtils } from '@cards-ts/pocket-tcg/dist/utils/controller-utils.js';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import {
    PlayCardResponseMessage,
    AttackResponseMessage,
    EndTurnResponseMessage,
    AttachEnergyResponseMessage,
    RetreatResponseMessage,
    SetupCompleteResponseMessage,
    SelectTargetResponseMessage,
    SelectCardResponseMessage,
    SelectEnergyResponseMessage,
    UseAbilityResponseMessage,
    UseStadiumResponseMessage,
} from '@cards-ts/pocket-tcg/dist/messages/response/index.js';
import { CreatureData, StadiumData, ToolData } from '@cards-ts/pocket-tcg/dist/repository/card-types.js';
import { ControllerState } from '@cards-ts/core';
import { LegalActionsGenerator } from '../../src/legal-actions-generator.js';
import { MAIN_ACTION_RESPONSE_TYPES } from '../../src/adapters/pocket-tcg/response-types.js';
import { getActionKey } from '../../src/utils/action-key.js';
import { MockCardRepository, createMockCardRepository, createInstancedFieldCard } from '../helpers/test-utils.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createGameAdapterConfig, getSharedTestConfig } from '../helpers/test-helpers.js';
import { createWaitingGameStateForMCTS } from '../helpers/test-state-builder.js';
import { GameContext } from '../../src/utils/game-context.js';

/** Once during your turn: heal 20 damage from your Active Pokemon. Usable from anywhere on the field. */
const ONCE_HEALER: CreatureData = {
    templateId: 'once-healer',
    name: 'Once Healer',
    maxHp: 70,
    type: 'water',
    weakness: 'grass',
    retreatCost: 1,
    attacks: [{ name: 'Splash', damage: 10, energyRequirements: [{ type: 'water', amount: 1 }] }],
    ability: {
        name: 'Soothing Wave',
        description: 'Once during your turn, you may heal 20 damage from your Active Pokemon.',
        trigger: { type: 'manual', unlimited: false },
        effects: [{
            type: 'hp',
            operation: 'heal',
            amount: { type: 'constant', value: 20 },
            target: { type: 'fixed', player: 'self', position: 'active' },
        }],
    },
};

/** Removes the retreat cost of the Pokemon it is attached to. */
const FREE_RETREAT_TOOL: ToolData = {
    templateId: 'free-retreat-tool',
    name: 'Free Retreat Tool',
    description: 'The Pokemon this card is attached to has no Retreat Cost.',
    effects: [{
        type: 'passive',
        modifier: { type: 'retreat-cost-modification', operation: 'decrease', amount: { type: 'constant', value: 4 }, target: { player: 'self' }, duration: { type: 'while-in-play' }},
    }],
} as ToolData;

/** Once during each player's turn: heal 20 damage from your Active Pokemon. */
const HEALING_STADIUM: StadiumData = {
    templateId: 'healing-stadium',
    name: 'Healing Stadium',
    effects: [{ type: 'hp', operation: 'heal', amount: { type: 'constant', value: 20 }, target: { type: 'fixed', player: 'self', position: 'active' }}],
    trigger: { type: 'manual', unlimited: false },
} as StadiumData;

type PassiveToolEffect = { modifier: ModifierShape };
type ModifierShape = { duration: unknown };

/** The default mock cards plus the custom fixtures above. */
const customRepository = () => new MockCardRepository({
    creatures: new Map([[ ONCE_HEALER.templateId, ONCE_HEALER ]]),
    tools: new Map([[ FREE_RETREAT_TOOL.templateId, FREE_RETREAT_TOOL ]]),
    stadiums: new Map([[ HEALING_STADIUM.templateId, HEALING_STADIUM ]]),
});

function legalActions(state: ControllerState<Controllers>, cardRepository: MockCardRepository): ResponseMessage[] {
    const config = createGameAdapterConfig(cardRepository);
    return new LegalActionsGenerator<ResponseMessage, Controllers>(config.actionsGenerator)
        .generateLegalActions(new GameContext(state, config), MAIN_ACTION_RESPONSE_TYPES);
}

/** The field positions of the generated ability actions, sorted. */
function abilityActions(state: ControllerState<Controllers>, cardRepository: MockCardRepository): number[] {
    return legalActions(state, cardRepository)
        .filter((action): action is UseAbilityResponseMessage => action instanceof UseAbilityResponseMessage)
        .map(action => action.fieldCardPosition)
        .sort();
}

function usedThisTurn(...keys: string[]) {
    return (state: ControllerState<Controllers>) => {
        state.turnState.usedAbilitiesThisTurn = keys;
    };
}

describe('LegalActionsGenerator', () => {
    let generator: LegalActionsGenerator<ResponseMessage, Controllers>;
    let cardRepository: MockCardRepository;

    beforeEach(() => {
        cardRepository = new MockCardRepository();
        const gameAdapterConfig = createGameAdapterConfig(cardRepository);
        generator = new LegalActionsGenerator(
            gameAdapterConfig.actionsGenerator,
        );
    });

    describe('generateCreatureActions', () => {
        it('should generate creature actions when bench has space', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withHand(0, [{ templateId: 'basic-creature', type: 'creature' }]),
                    StateBuilder.withCreatures(0, 'basic-creature'),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const creatureActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'creature');
            
            expect(creatureActions).to.have.length(1);
        });

        it('should not generate creature actions when bench is full', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withHand(0, [{ templateId: 'basic-creature', type: 'creature' }]),
                    StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'basic-creature', 'basic-creature' ]),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const creatureActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'creature',
            );
            
            expect(creatureActions).to.have.length(0);
        });
    });

    describe('generateEnergyActions', () => {
        it('should generate energy actions when not first turn', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withTurnNumber(2),
                    StateBuilder.withCurrentEnergy(0, 'fire'),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const energyActions = actions.filter(action => action instanceof AttachEnergyResponseMessage);
            
            expect(energyActions).to.have.length(1);
        });

        it('should not generate energy actions on first turn', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withTurnNumber(1),
                    StateBuilder.withFirstTurnRestriction(true),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const energyActions = actions.filter(action => action instanceof AttachEnergyResponseMessage);
            
            expect(energyActions).to.have.length(0);
        });
    });

    describe('generateAttackActions', () => {
        it('should generate attack actions when sufficient energy', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withEnergy('basic-creature-0', { fire: 1 }),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const attackActions = actions.filter(action => action instanceof AttackResponseMessage);
            
            expect(attackActions).to.have.length(1);
        });

        it('should not generate attack actions when insufficient energy', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.withCreatures(0, 'basic-creature'),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const attackActions = actions.filter(action => action instanceof AttackResponseMessage);
            
            expect(attackActions).to.have.length(0);
        });

        it('should generate multiple attack actions for creatures with multiple attacks', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'multi-attack-creature'),
                    StateBuilder.withEnergy('multi-attack-creature-0', { water: 3 }),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const attackActions = actions.filter(action => action instanceof AttackResponseMessage);
            
            expect(attackActions).to.have.length(2);
            expect(attackActions[0].attackIndex).to.equal(0);
            expect(attackActions[1].attackIndex).to.equal(1);
        });
    });

    describe('generateToolActions', () => {
        it('should generate tool actions when tools in hand and creatures on field', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withHand(0, [{ templateId: 'basic-tool', type: 'tool' }]),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const toolActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'tool',
            ) as PlayCardResponseMessage[];
            
            expect(toolActions).to.have.length(1);
            expect(toolActions[0].templateId).to.equal('basic-tool');
            expect(toolActions[0].targetPlayerId).to.equal(0);
            expect(toolActions[0].targetFieldIndex).to.equal(0);
        });

        it.skip('should not generate tool actions when no creatures on field', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    // Clear creatures field and add tool to hand
                    state.field.creatures[0] = [];
                    state.hand[0] = [{ instanceId: 'basic-tool-1', templateId: 'basic-tool', type: 'tool' }];
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const toolActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'tool',
            );
            
            expect(toolActions).to.have.length(0);
        });
    });

    describe('generateStadiumActions', () => {
        it('should generate stadium actions when stadium is in hand and not yet played this turn', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);

            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withHand(0, [{ templateId: 'basic-stadium', type: 'stadium' }]),
                ),
                cardRepository,
            );

            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const stadiumActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'stadium',
            ) as PlayCardResponseMessage[];

            expect(stadiumActions).to.have.length(1);
            expect(stadiumActions[0].templateId).to.equal('basic-stadium');
        });

        it('should not generate stadium actions when a stadium was already played this turn', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);

            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature'),
                    StateBuilder.withHand(0, [{ templateId: 'basic-stadium', type: 'stadium' }]),
                    (state) => {
                        state.turnState.stadiumPlayedThisTurn = true;
                    },
                ),
                cardRepository,
            );

            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const stadiumActions = actions.filter(action => action instanceof PlayCardResponseMessage && action.cardType === 'stadium',
            );

            expect(stadiumActions).to.have.length(0);
        });
    });

    // A stadium in play with a manual ability can be used once per turn (search used to miss this).
    describe('generateStadiumUseActions', () => {
        it('is offered for a manual stadium, and the engine accepts it', () => {
            const cardRepository = customRepository();
            const config = createGameAdapterConfig(cardRepository);
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withDamage('basic-creature-0', 30),
                StateBuilder.withStadium('healing-stadium', 1, 'Healing Stadium'),
            ), cardRepository);

            expect(legalActions(state, cardRepository).filter(action => action instanceof UseStadiumResponseMessage)).to.have.length(1);

            const driver = config.driverFactory(state, []);
            expect(driver.handleEvent(0, new UseStadiumResponseMessage(), undefined)).to.equal(true);
            driver.resume();
            const after = driver.getState();
            expect(after.field.creatures[0][0].damageTaken).to.equal(10);
            // Once per turn: not offered again.
            expect(legalActions(after, cardRepository).filter(action => action instanceof UseStadiumResponseMessage)).to.be.empty;
        });

        it('is not offered for a stadium without a manual ability', () => {
            const cardRepository = customRepository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withStadium('basic-stadium'),
            ), cardRepository);

            expect(legalActions(state, cardRepository).filter(action => action instanceof UseStadiumResponseMessage)).to.be.empty;
        });
    });

    /*
     * A Pokemon's manual ability can be used from the bench as well as the Active Spot, once per turn
     * unless it says otherwise, and only when its effect can do something. These specs pin the
     * generated ability actions to exactly the ones the engine accepts.
     */
    describe('generateAbilityActions', () => {
        it('offers a benched Pokemon\'s ability at its bench position', () => {
            const cardRepository = customRepository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'once-healer' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withDamage('basic-creature-0', 30),
            ), cardRepository);

            expect(abilityActions(state, cardRepository)).to.deep.equal([ 2 ]);
        });

        it('offers the active and benched abilities each once', () => {
            const cardRepository = customRepository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'once-healer', [ 'once-healer' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withDamage('once-healer-0', 30),
            ), cardRepository);

            expect(abilityActions(state, cardRepository)).to.deep.equal([ 0, 1 ]);
        });

        it('stops offering a once-per-turn ability after it is used, but not another Pokemon\'s', () => {
            const cardRepository = customRepository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'once-healer', [ 'once-healer' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withDamage('once-healer-0', 30),
                // The engine's key for a used ability: instance id, then the ability's name.
                usedThisTurn('once-healer-0-Soothing Wave'),
            ), cardRepository);

            expect(abilityActions(state, cardRepository)).to.deep.equal([ 1 ]);
        });

        it('does not offer an ability whose effect has nothing to do', () => {
            const cardRepository = customRepository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'once-healer' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
            ), cardRepository);

            expect(abilityActions(state, cardRepository)).to.deep.equal([]);
        });

        it('generates only ability actions the engine accepts, and using one from the bench applies it once', () => {
            const cardRepository = customRepository();
            const config = createGameAdapterConfig(cardRepository);
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'once-healer' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withDamage('basic-creature-0', 30),
            ), cardRepository);

            expect(abilityActions(state, cardRepository)).to.deep.equal([ 1 ]);
            const driver = config.driverFactory(state, []);
            expect(driver.handleEvent(0, new UseAbilityResponseMessage(1), undefined)).to.equal(true);
            driver.resume();
            const after = driver.getState();

            expect(after.field.creatures[0][0].damageTaken).to.equal(10);
            // Healing 10 more is still possible, but the ability was used this turn.
            expect(abilityActions(after, cardRepository)).to.deep.equal([]);
        });
    });

    /*
     * "Attach 3 interchangeable energy units across chosen Pokemon in any way you like" needs a
     * combinations-WITH-repetition action space (the same target may appear more than once), as opposed
     * to the plain n-choose-k combinations used for "pick 2 distinct Pokemon".
     */
    describe('generateTargetSelectionActions with allowRepeats', () => {
        function handlerDataWithPendingFieldSelection(availableTargets: Array<{ playerId: number; fieldIndex: number }>, count: number, allowRepeats: boolean, bounds: { minTargets?: number, maxTargets?: number } = {}) {
            return {
                turn: 0,
                setup: { playersReady: [ true, true ] },
                hand: { hand: [], sizes: [ 0, 0 ] },
                field: { creatures: [[], []] },
                turnState: {
                    pendingSelection: {
                        selectionType: 'field',
                        count,
                        availableTargets,
                        allowRepeats,
                        ...bounds,
                    },
                },
            } as unknown as ReturnType<typeof ControllerUtils.createPlayerView>;
        }

        /** Each generated selection as its list of field indexes, in generation order. */
        function targetIndexes(actions: ResponseMessage[]): number[][] {
            return actions.map(action => (action as SelectTargetResponseMessage).targets.map(target => target.fieldIndex));
        }

        it('generates C(n+k-1, k) combinations-with-replacement when allowRepeats is set (3 targets, count 3 -> 10)', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);

            const availableTargets = [
                { playerId: 0, fieldIndex: 0 },
                { playerId: 0, fieldIndex: 1 },
                { playerId: 0, fieldIndex: 2 },
            ];
            const handlerData = handlerDataWithPendingFieldSelection(availableTargets, 3, true);

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-target-response' ]);

            expect(actions.length).to.equal(10, 'C(3+3-1, 3) = 10 distinct multisets');
            for (const action of actions) {
                expect(action).to.be.instanceOf(SelectTargetResponseMessage);
            }

            // Every action must be a genuinely distinct multiset (as a sorted-fieldIndex signature).
            const signatures = actions.map(a => (a as InstanceType<typeof SelectTargetResponseMessage>).targets
                .map(t => t.fieldIndex)
                .sort((x, y) => x - y)
                .join(','));
            expect(new Set(signatures).size).to.equal(10, 'No two actions should represent the same multiset');
        });

        it('handles count > distinct targets when allowRepeats is set (2 targets, count 3 -> 4)', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);

            const availableTargets = [
                { playerId: 0, fieldIndex: 0 },
                { playerId: 0, fieldIndex: 1 },
            ];
            const handlerData = handlerDataWithPendingFieldSelection(availableTargets, 3, true);

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-target-response' ]);

            // C(2+3-1, 3) = C(4,3) = 4
            expect(actions.length).to.equal(4);
        });

        it('still generates only n-choose-k combinations without allowRepeats (3 targets, count 2 -> 3)', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);

            const availableTargets = [
                { playerId: 0, fieldIndex: 0 },
                { playerId: 0, fieldIndex: 1 },
                { playerId: 0, fieldIndex: 2 },
            ];
            const handlerData = handlerDataWithPendingFieldSelection(availableTargets, 2, false);

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-target-response' ]);

            expect(actions.length).to.equal(3, 'C(3,2) = 3, no repeated-target combinations');
            for (const action of actions) {
                const targets = (action as InstanceType<typeof SelectTargetResponseMessage>).targets;
                const fieldIndexes = targets.map(t => t.fieldIndex);
                expect(new Set(fieldIndexes).size).to.equal(fieldIndexes.length, 'No duplicate target within a single action');
            }
        });

        // "Choose up to N" field selections may pick fewer than N.
        it('offers every size from minTargets to maxTargets (3 targets, count 2, 1..3 -> 3 + 3 + 1)', () => {
            const gameAdapterConfig = createGameAdapterConfig(new MockCardRepository());
            const availableTargets = [
                { playerId: 0, fieldIndex: 0 },
                { playerId: 0, fieldIndex: 1 },
                { playerId: 0, fieldIndex: 2 },
            ];
            // count is neither bound, so the bounds (not count) must decide the sizes.
            const handlerData = handlerDataWithPendingFieldSelection(availableTargets, 2, false, { minTargets: 1, maxTargets: 3 });

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-target-response' ]);

            expect(targetIndexes(actions)).to.deep.equal([
                [ 0 ], [ 1 ], [ 2 ],
                [ 0, 1 ], [ 0, 2 ], [ 1, 2 ],
                [ 0, 1, 2 ],
            ]);
        });

        it('combines minTargets/maxTargets with allowRepeats: every size, with repeats (2 targets, 1..2)', () => {
            const gameAdapterConfig = createGameAdapterConfig(new MockCardRepository());
            const availableTargets = [
                { playerId: 0, fieldIndex: 0 },
                { playerId: 0, fieldIndex: 1 },
            ];
            const handlerData = handlerDataWithPendingFieldSelection(availableTargets, 2, true, { minTargets: 1, maxTargets: 2 });

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-target-response' ]);

            expect(targetIndexes(actions)).to.deep.equal([
                [ 0 ], [ 1 ],
                [ 0, 0 ], [ 0, 1 ], [ 1, 1 ],
            ]);
        });
    });

    describe('generateSelectCardActions', () => {
        // An "up to N" card selection used to offer only the maximum.
        it('offers every size from the minimum to the maximum, including none when the minimum is 0', () => {
            const cardRepository = customRepository();
            const config = createGameAdapterConfig(cardRepository);
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
            ), cardRepository);
            const handlerData = new GameContext(state, config).handlerData;
            const cards = [ 'basic-creature', 'basic-supporter', 'basic-item' ].map((templateId, i) => ({ templateId, instanceId: `card-${i}`, type: 'creature' }));
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (handlerData.turnState as any).pendingSelection = { selectionType: 'card', playerId: 0, ownerId: 0, location: 'hand', count: 2, minCount: 0, maxCount: 2, availableCards: cards };

            const selections = config.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-card-response' ])
                .map(action => (action as SelectCardResponseMessage));
            const sizes = selections.map(action => action.cardTemplateIds.length);
            // C(3,0) + C(3,1) + C(3,2)
            expect(sizes.sort()).to.deep.equal([ 0, 1, 1, 1, 2, 2, 2 ]);
        });
    });

    describe('generateSelectEnergyActions', () => {
        it('offers every size from minCount to maxCount (3 options, 0..2 -> 1 + 3 + 3)', () => {
            const gameAdapterConfig = createGameAdapterConfig(new MockCardRepository());
            const handlerData = {
                turn: 0,
                setup: { playersReady: [ true, true ] },
                hand: { hand: [], sizes: [ 0, 0 ] },
                field: { creatures: [[], []] },
                turnState: {
                    pendingSelection: {
                        selectionType: 'energy',
                        playerId: 0,
                        count: 2,
                        minCount: 0,
                        maxCount: 2,
                        availableEnergy: [
                            { playerId: 0, fieldIndex: 0, energyType: 'fire' },
                            { playerId: 0, fieldIndex: 1, energyType: 'fire' },
                            { playerId: 0, fieldIndex: 1, energyType: 'water' },
                        ],
                    },
                },
            } as unknown as ReturnType<typeof ControllerUtils.createPlayerView>;

            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'select-energy-response' ]);

            expect(actions.map(action => (action as SelectEnergyResponseMessage).selectedTargets
                .map(target => `${target.fieldIndex}:${target.energyType}`))).to.deep.equal([
                [],
                [ '0:fire' ], [ '1:fire' ], [ '1:water' ],
                [ '0:fire', '1:fire' ], [ '0:fire', '1:water' ], [ '1:fire', '1:water' ],
            ]);
        });
    });

    describe('generateLegalActions', () => {
        it('should always include EndTurnResponseMessage', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.withCreatures(0, 'basic-creature'),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            const endTurnActions = actions.filter(action => action instanceof EndTurnResponseMessage);
            
            expect(endTurnActions).to.have.length(1);
        });

        it('should generate multiple action types when conditions are met', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                StateBuilder.combine(
                    StateBuilder.withHand(0, [
                        { templateId: 'basic-creature', type: 'creature' },
                        { templateId: 'basic-supporter', type: 'supporter' },
                    ]),
                    StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature' ]),
                    StateBuilder.withEnergy('basic-creature-0', { fire: 2 }),
                    StateBuilder.withTurnNumber(2),
                    StateBuilder.withCurrentEnergy(0, 'fire'),
                ),
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);
            
            // Should have: creature, supporter, item, energy, attack, retreat, end turn
            expect(actions.length).to.be.greaterThan(5);
            
            const actionTypes = actions.map(action => action.constructor.name);
            expect(actionTypes).to.include('PlayCardResponseMessage'); // creature, supporter, item
            expect(actionTypes).to.include('AttachEnergyResponseMessage');
            expect(actionTypes).to.include('AttackResponseMessage');
            expect(actionTypes).to.include('RetreatResponseMessage');
            expect(actionTypes).to.include('EndTurnResponseMessage');
        });

        it('should generate valid creature play actions', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    state.field.creatures[0] = [ createInstancedFieldCard('basic-creature', 'creature-0', 0) ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-1', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [
                        { instanceId: 'card-1', templateId: 'basic-creature', type: 'creature' },
                        { instanceId: 'card-2', templateId: 'basic-creature', type: 'creature' },
                    ];
                    state.hand[1] = [];
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const playCardActions = actions.filter(a => a instanceof PlayCardResponseMessage);
            expect(playCardActions.length).to.be.greaterThan(0, 'Should generate creature play actions');
            
            const creatureActions = playCardActions.filter(a => (a).cardType === 'creature');
            expect(creatureActions.length).to.equal(1, 'Two copies of one creature in hand are one play');
        });

        it('should generate supporter actions when available', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    state.field.creatures[0] = [ createInstancedFieldCard('basic-creature', 'creature-0', 30) ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-1', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [
                        { instanceId: 'card-1', templateId: 'basic-supporter', type: 'supporter' },
                    ];
                    state.hand[1] = [];
                    state.turnState.supporterPlayedThisTurn = false;
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const supporterActions = actions.filter(a => a instanceof PlayCardResponseMessage && (a).cardType === 'supporter');
            expect(supporterActions.length).to.be.greaterThan(0, 'Should generate supporter actions when available');
        });

        it('should not generate supporter actions when already played', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    state.field.creatures[0] = [ createInstancedFieldCard('basic-creature', 'creature-0', 0) ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-1', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [
                        { instanceId: 'card-1', templateId: 'basic-supporter', type: 'supporter' },
                    ];
                    state.hand[1] = [];
                    state.turnState.supporterPlayedThisTurn = true;
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const supporterActions = actions.filter(a => a instanceof PlayCardResponseMessage && (a).cardType === 'supporter');
            expect(supporterActions.length).to.equal(0, 'Should not generate supporter actions when already played this turn');
        });

        it('should generate energy attachment actions', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    state.field.creatures[0] = [ createInstancedFieldCard('basic-creature', 'creature-0', 0) ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-1', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [];
                    state.hand[1] = [];
                    state.energy.availableTypes = [[ 'fire' ], [ 'fire' ]];
                    state.energy.currentEnergy[0] = 'fire';
                    state.energy.currentEnergy[1] = null;
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const energyActions = actions.filter(a => a instanceof AttachEnergyResponseMessage);
            expect(energyActions.length).to.be.greaterThan(0, 'Should generate energy attachment actions when available');
        });

        it('should always include end turn action', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    state.field.creatures[0] = [ createInstancedFieldCard('basic-creature', 'creature-0', 0) ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-1', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [];
                    state.hand[1] = [];
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const endTurnActions = actions.filter(a => a instanceof EndTurnResponseMessage);
            expect(endTurnActions.length).to.be.greaterThan(0, 'Should always include end turn action');
        });

        it('should respect bench size limits', () => {
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            const gameState = createWaitingGameStateForMCTS(
                (state) => {
                    // Fill bench to capacity (3 creatures + 1 active = 4 total)
                    state.field.creatures[0] = [
                        createInstancedFieldCard('basic-creature', 'creature-0', 0),
                        createInstancedFieldCard('basic-creature', 'creature-1', 0),
                        createInstancedFieldCard('basic-creature', 'creature-2', 0),
                        createInstancedFieldCard('basic-creature', 'creature-3', 0),
                    ];
                    state.field.creatures[1] = [ createInstancedFieldCard('basic-creature', 'creature-4', 0) ];
                    state.setup.playersReady = [ true, true ];
                    state.hand[0] = [
                        { instanceId: 'card-1', templateId: 'basic-creature', type: 'creature' },
                    ];
                    state.hand[1] = [];
                },
                cardRepository,
            );
            
            const ctx = new GameContext(gameState, gameAdapterConfig);
            const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

            const creatureActions = actions.filter(a => a instanceof PlayCardResponseMessage && (a).cardType === 'creature');
            expect(creatureActions.length).to.equal(0, 'Should not generate creature actions when bench is full');
        });

        /*
         * Each legal move is listed once. A random rollout picks uniformly from the list, so a move generated twice (an
         * evolution offered as both a play-card and an evolve response, or two copies of one card in hand) would be played
         * twice as often as its alternatives.
         */
        describe('lists each legal action once', () => {
            const cardRepository = new MockCardRepository();
            const state = () => createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withTurnNumber(3),
                StateBuilder.withHand(0, [
                    { templateId: 'evolved-creature', type: 'creature' },
                    { templateId: 'basic-creature', type: 'creature' },
                    { templateId: 'basic-creature', type: 'creature' },
                ]),
            ), cardRepository);

            it('offers the evolution once, though play-card and evolve both generate it', () => {
                const evolutions = legalActions(state(), cardRepository).filter(action => action.type === 'evolve-response');
                expect(evolutions).to.have.length(1);
            });

            it('offers one play of a card held twice', () => {
                const plays = legalActions(state(), cardRepository)
                    .filter(action => action.type === 'play-card-response' && (action as { templateId?: string }).templateId === 'basic-creature');
                expect(plays).to.have.length(1);
            });

            it('lists no move twice', () => {
                const keys = legalActions(state(), cardRepository).map(getActionKey);
                expect(keys.length).to.be.greaterThan(2);
                expect(new Set(keys).size).to.equal(keys.length);
            });
        });
    });

    describe('setup phase handling', () => {
        it('should generate all setup combinations for basic creatures only', function() {
            /*
             * SCENARIO: Player during setup phase needs to select active basic creature and bench
             * Should generate all valid combinations: each basic creature as active, with all unique sets of remaining basic creatures (0-3) on bench
             * Bench order doesn't matter (only combinations, not permutations)
             * 
             * For 3 basic creatures:
             * - 3 active choices
             * - For each active, 2 remaining creatures can form:
             *   - 0 bench: 1 way
             *   - 1 bench: 2 ways (each of 2 remaining)
             *   - 2 bench: 1 way (both together)
             * - Total: 3 * (1 + 2 + 1) = 3 * 4 = 12 combinations
             */
            const cardRepository = new MockCardRepository();
            const gameAdapterConfig = createGameAdapterConfig(cardRepository);
            
            // Create a simple handler data object with 3 basic creatures in hand
            const handlerData = {
                turn: 0,
                setup: { playersReady: [ false, false ] },
                hand: {
                    hand: [
                        { templateId: 'basic-creature', type: 'creature' },
                        { templateId: 'basic-creature', type: 'creature' },
                        { templateId: 'basic-creature', type: 'creature' },
                    ],
                    sizes: [ 3, 5 ],
                },
                field: { creatures: [[], []] },
            } as unknown as ReturnType<typeof ControllerUtils.createPlayerView>;
            
            // Call the ActionsGenerator directly (not LegalActionsGenerator which wraps it)
            const actions = gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'setup-complete' ]);
            
            // All returned actions should be SetupCompleteResponseMessage
            expect(actions).to.be.an('array', 'Actions should be an array');
            expect(actions.length).to.be.greaterThan(0, 'Should generate at least one setup action');
            
            for (const action of actions) {
                expect(action).to.be.instanceOf(SetupCompleteResponseMessage, 'All setup actions should be SetupCompleteResponseMessage');
            }
            
            // Verify we generate all combinations for 3 creatures (12 total)
            expect(actions.length).to.equal(12, 'Should generate 12 setup combinations for 3 basic creatures (order-independent bench)');
        });
    });

    describe('response type generation', () => {
        describe('AttackResponseMessage', () => {
            it('should generate AttackResponseMessage when energy available', () => {
                const cardRepository = new MockCardRepository();
                const gameAdapterConfig = createGameAdapterConfig(cardRepository);
                
                const gameState = createWaitingGameStateForMCTS(
                    StateBuilder.combine(
                        () => StateBuilder.createActionPhaseState(),
                        StateBuilder.withCreatures(0, 'basic-creature'),
                        StateBuilder.withCreatures(1, 'basic-creature'),
                        StateBuilder.withEnergy('basic-creature-0', { fire: 1 }),
                    ),
                    cardRepository,
                );
                
                const ctx = new GameContext(gameState, gameAdapterConfig);
                const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

                const attackActions = actions.filter(action => action instanceof AttackResponseMessage);
                expect(attackActions.length).to.be.greaterThan(0, 'Should generate attack actions when energy available');
            });
        });

        describe('AttachEnergyResponseMessage', () => {
            it('should generate AttachEnergyResponseMessage when creatures available', () => {
                const cardRepository = new MockCardRepository();
                const gameAdapterConfig = createGameAdapterConfig(cardRepository);
                
                const gameState = createWaitingGameStateForMCTS(
                    StateBuilder.combine(
                        () => StateBuilder.createActionPhaseState(),
                        StateBuilder.withCreatures(0, 'basic-creature'),
                        StateBuilder.withCurrentEnergy(0, 'fire'),
                    ),
                    cardRepository,
                );
                
                const ctx = new GameContext(gameState, gameAdapterConfig);
                const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

                const energyActions = actions.filter(action => action instanceof AttachEnergyResponseMessage);
                expect(energyActions.length).to.be.greaterThan(0, 'Should generate energy attachment actions');
            });
        });

        describe('EndTurnResponseMessage', () => {
            it('should always generate EndTurnResponseMessage as fallback', () => {
                const cardRepository = new MockCardRepository();
                const gameAdapterConfig = createGameAdapterConfig(cardRepository);
                
                const gameState = createWaitingGameStateForMCTS(
                    StateBuilder.combine(
                        () => StateBuilder.createActionPhaseState(),
                        StateBuilder.withCreatures(0, 'basic-creature'),
                    ),
                    cardRepository,
                );
                
                const ctx = new GameContext(gameState, gameAdapterConfig);
                const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

                const endTurnActions = actions.filter(action => action instanceof EndTurnResponseMessage);
                expect(endTurnActions.length).to.be.greaterThan(0, 'Should always generate end turn action');
            });
        });

        describe('RetreatResponseMessage', () => {
            it('should generate RetreatResponseMessage when energy available', () => {
                const cardRepository = new MockCardRepository();
                const gameAdapterConfig = createGameAdapterConfig(cardRepository);
                
                const gameState = createWaitingGameStateForMCTS(
                    StateBuilder.combine(
                        () => StateBuilder.createActionPhaseState(),
                        StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature' ]), // Add bench creature
                        StateBuilder.withCreatures(1, 'tank-pokemon'),
                        StateBuilder.withEnergy('basic-creature-0', { fire: 1 }),
                    ),
                    cardRepository,
                );
                
                const ctx = new GameContext(gameState, gameAdapterConfig);
                const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

                const retreatActions = actions.filter(action => action instanceof RetreatResponseMessage);
                expect(retreatActions.length).to.be.greaterThan(0, 'Should generate retreat actions when energy available');
            });

            // The effective retreat cost depends on tools and passive effects, not only the printed cost.
            it('is offered to every bench Pokemon when a tool removes the retreat cost', () => {
                const cardRepository = customRepository();
                const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'basic-creature' ]),
                    StateBuilder.withCreatures(1, 'basic-creature'),
                    StateBuilder.withTool('basic-creature-0', 'free-retreat-tool'),
                ), cardRepository);
                // The tool's passive, registered as the engine does when the tool is attached.
                const modifier = (FREE_RETREAT_TOOL.effects[0] as unknown as PassiveToolEffect).modifier;
                state.effects.activePassiveEffects.push({
                    id: `${state.effects.nextEffectId++}`, sourcePlayer: 0, effectName: FREE_RETREAT_TOOL.name, effect: modifier,
                    duration: modifier.duration, createdTurn: state.turnCounter.turnNumber, cardInstanceId: 'basic-creature-0',
                } as unknown as typeof state.effects.activePassiveEffects[number]);

                const retreats = legalActions(state, cardRepository).filter(action => action instanceof RetreatResponseMessage);
                expect(retreats.map(action => (action).benchIndex)).to.deep.equal([ 0, 1 ]);
            });

            it('is not offered when the active cannot pay its retreat cost', () => {
                const cardRepository = customRepository();
                const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                    StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature' ]),
                    StateBuilder.withCreatures(1, 'basic-creature'),
                ), cardRepository);

                expect(legalActions(state, cardRepository).filter(action => action instanceof RetreatResponseMessage)).to.be.empty;
            });
        });

        describe('PlayCardResponseMessage', () => {
            it('should generate PlayCardResponseMessage for creatures', () => {
                const cardRepository = new MockCardRepository();
                const gameAdapterConfig = createGameAdapterConfig(cardRepository);
                
                const gameState = createWaitingGameStateForMCTS(
                    StateBuilder.combine(
                        () => StateBuilder.createActionPhaseState(),
                        StateBuilder.withCreatures(0, 'basic-creature'),
                        StateBuilder.withHand(0, [{ templateId: 'basic-creature', type: 'creature' as const }]),
                    ),
                    cardRepository,
                );
                
                const ctx = new GameContext(gameState, gameAdapterConfig);
                const actions = generator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES);

                const playCardActions = actions.filter(action => action instanceof PlayCardResponseMessage);
                expect(playCardActions.length).to.be.greaterThan(0, 'Should generate creature play actions');
            });
        });
    });
});

describe('Legal Actions Validation', () => {
    let legalActionsGenerator: LegalActionsGenerator<ResponseMessage, Controllers>;

    beforeEach(() => {
        const cardRepository = createMockCardRepository();
        const gameAdapterConfig = createGameAdapterConfig(cardRepository);
        legalActionsGenerator = new LegalActionsGenerator(
            gameAdapterConfig.actionsGenerator,
        );
    });

    /*
     * The active (retreat cost 1) has the energy to retreat to its one bench Pokemon, so retreatedThisTurn
     * is the only thing that differs between these two cases.
     */
    function retreatState(retreatedThisTurn: boolean) {
        return createWaitingGameStateForMCTS(
            StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'tank-pokemon' ]),
                StateBuilder.withCreatures(1, 'tank-pokemon', []),
                StateBuilder.withEnergy('basic-creature-0', { fire: 1 }),
                (state) => {
                    state.turnState.retreatedThisTurn = retreatedThisTurn;
                },
            ),
            createMockCardRepository(),
        );
    }

    function retreatBenchIndexes(retreatedThisTurn: boolean): number[] {
        const gameAdapterConfig = createGameAdapterConfig(createMockCardRepository());
        const ctx = new GameContext(retreatState(retreatedThisTurn), gameAdapterConfig);
        return legalActionsGenerator.generateLegalActions(ctx, MAIN_ACTION_RESPONSE_TYPES)
            .filter((action): action is RetreatResponseMessage => action instanceof RetreatResponseMessage)
            .map(action => action.benchIndex);
    }

    it('should filter out retreat actions when retreatedThisTurn=true', () => {
        expect(retreatBenchIndexes(true)).to.deep.equal([], 'Should not generate retreat actions when retreatedThisTurn=true');

        // The engine's validation would reject it too; the generator should not propose it in the first place.
        const gameAdapterConfig = createGameAdapterConfig(createMockCardRepository());
        const handlerData = new GameContext(retreatState(true), gameAdapterConfig).handlerData;
        expect(gameAdapterConfig.actionsGenerator.generateCandidateActions(handlerData, 0, [ 'retreat-response' ])).to.deep.equal([]);
    });

    it('should allow retreat actions when retreatedThisTurn=false', () => {
        expect(retreatBenchIndexes(false)).to.deep.equal([ 0 ], 'Should generate retreat actions when retreatedThisTurn=false');
    });
});

describe('Legal Actions - Turn vs Waiting Controller', () => {
    let legalActionsGenerator: LegalActionsGenerator<ResponseMessage, Controllers>;
    let gameAdapterConfig: ReturnType<typeof getSharedTestConfig>;

    beforeEach(() => {
        gameAdapterConfig = getSharedTestConfig();
        legalActionsGenerator = new LegalActionsGenerator(
            gameAdapterConfig.actionsGenerator,
        );
    });

    it('should use waiting controller to determine current player, not turn controller', () => {
        // Test that legal actions generator reads from waiting controller, not turn
        const cardRepository = new MockCardRepository();
        const gameState = createWaitingGameStateForMCTS(
            StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
            ),
            cardRepository,
        );

        // GameContext uses waiting controller internally — turn field manipulation not needed
        const ctx = new GameContext(gameState, gameAdapterConfig);

        // Generate legal actions
        const legalActions = legalActionsGenerator.generateLegalActions(
            ctx,
            [ 'play-card-response', 'attack-response', 'end-turn-response' ] as const,
        );

        // Should have generated some actions (doesn't have to be specific type, just verify no crash)
        expect(legalActions).to.be.an('array');
    });
});

