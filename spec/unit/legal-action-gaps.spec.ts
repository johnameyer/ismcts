import { expect } from 'chai';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { RetreatResponseMessage, SelectCardResponseMessage, UseStadiumResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/index.js';
import { StadiumData, ToolData } from '@cards-ts/pocket-tcg/dist/repository/card-types.js';
import { ControllerState } from '@cards-ts/core';
import { LegalActionsGenerator } from '../../src/legal-actions-generator.js';
import { MAIN_ACTION_RESPONSE_TYPES } from '../../src/adapters/pocket-tcg/response-types.js';
import { GameContext } from '../../src/utils/game-context.js';
import { MockCardRepository } from '../helpers/test-utils.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createGameAdapterConfig } from '../helpers/test-helpers.js';
import { createWaitingGameStateForMCTS } from '../helpers/test-state-builder.js';

/*
 * Legal actions the search used to miss: retreats made affordable by a cost modifier, a stadium's
 * manual ability, and "up to N" card selections below the maximum.
 */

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

const repository = () => new MockCardRepository({
    tools: new Map([[ FREE_RETREAT_TOOL.templateId, FREE_RETREAT_TOOL ]]),
    stadiums: new Map([[ HEALING_STADIUM.templateId, HEALING_STADIUM ]]),
});

function legalActions(state: ControllerState<Controllers>, cardRepository: MockCardRepository): ResponseMessage[] {
    const config = createGameAdapterConfig(cardRepository);
    return new LegalActionsGenerator<ResponseMessage, Controllers>(config.actionsGenerator)
        .generateLegalActions(new GameContext(state, config), MAIN_ACTION_RESPONSE_TYPES);
}

describe('Legal action gaps', () => {
    describe('retreat', () => {
        it('is offered to every bench Pokemon when a tool removes the retreat cost', () => {
            const cardRepository = repository();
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
            const cardRepository = repository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature' ]),
                StateBuilder.withCreatures(1, 'basic-creature'),
            ), cardRepository);

            expect(legalActions(state, cardRepository).filter(action => action instanceof RetreatResponseMessage)).to.be.empty;
        });
    });

    describe('stadium ability', () => {
        it('is offered for a manual stadium, and the engine accepts it', () => {
            const cardRepository = repository();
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
            const cardRepository = repository();
            const state = createWaitingGameStateForMCTS(StateBuilder.combine(
                StateBuilder.withCreatures(0, 'basic-creature'),
                StateBuilder.withCreatures(1, 'basic-creature'),
                StateBuilder.withStadium('basic-stadium'),
            ), cardRepository);

            expect(legalActions(state, cardRepository).filter(action => action instanceof UseStadiumResponseMessage)).to.be.empty;
        });
    });

    describe('card selection', () => {
        it('offers every size from the minimum to the maximum, including none when the minimum is 0', () => {
            const cardRepository = repository();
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
});
