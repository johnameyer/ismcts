import { expect } from 'chai';
import { ResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response-message.js';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { UseAbilityResponseMessage } from '@cards-ts/pocket-tcg/dist/messages/response/index.js';
import { CreatureData } from '@cards-ts/pocket-tcg/dist/repository/card-types.js';
import { ControllerState } from '@cards-ts/core';
import { LegalActionsGenerator } from '../../src/legal-actions-generator.js';
import { MAIN_ACTION_RESPONSE_TYPES } from '../../src/adapters/pocket-tcg/response-types.js';
import { GameContext } from '../../src/utils/game-context.js';
import { MockCardRepository } from '../helpers/test-utils.js';
import { StateBuilder } from '../helpers/state-builder.js';
import { createGameAdapterConfig } from '../helpers/test-helpers.js';
import { createWaitingGameStateForMCTS } from '../helpers/test-state-builder.js';

/*
 * A Pokemon's manual ability can be used from the bench as well as the Active Spot, once per turn
 * unless it says otherwise, and only when its effect can do something. These specs pin the
 * generated ability actions to exactly the ones the engine accepts.
 */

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

const repository = () => new MockCardRepository({ creatures: new Map([[ ONCE_HEALER.templateId, ONCE_HEALER ]]) });

function abilityActions(state: ControllerState<Controllers>, cardRepository: MockCardRepository): number[] {
    const config = createGameAdapterConfig(cardRepository);
    const actions = new LegalActionsGenerator<ResponseMessage, Controllers>(config.actionsGenerator)
        .generateLegalActions(new GameContext(state, config), MAIN_ACTION_RESPONSE_TYPES);
    return actions.filter((action): action is UseAbilityResponseMessage => action instanceof UseAbilityResponseMessage)
        .map(action => action.fieldCardPosition)
        .sort();
}

function usedThisTurn(...keys: string[]) {
    return (state: ControllerState<Controllers>) => {
        state.turnState.usedAbilitiesThisTurn = keys;
    };
}

describe('Ability actions', () => {
    it('offers a benched Pokemon\'s ability at its bench position', () => {
        const cardRepository = repository();
        const state = createWaitingGameStateForMCTS(StateBuilder.combine(
            StateBuilder.withCreatures(0, 'basic-creature', [ 'basic-creature', 'once-healer' ]),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withDamage('basic-creature-0', 30),
        ), cardRepository);

        expect(abilityActions(state, cardRepository)).to.deep.equal([ 2 ]);
    });

    it('offers the active and benched abilities each once', () => {
        const cardRepository = repository();
        const state = createWaitingGameStateForMCTS(StateBuilder.combine(
            StateBuilder.withCreatures(0, 'once-healer', [ 'once-healer' ]),
            StateBuilder.withCreatures(1, 'basic-creature'),
            StateBuilder.withDamage('once-healer-0', 30),
        ), cardRepository);

        expect(abilityActions(state, cardRepository)).to.deep.equal([ 0, 1 ]);
    });

    it('stops offering a once-per-turn ability after it is used, but not another Pokemon\'s', () => {
        const cardRepository = repository();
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
        const cardRepository = repository();
        const state = createWaitingGameStateForMCTS(StateBuilder.combine(
            StateBuilder.withCreatures(0, 'basic-creature', [ 'once-healer' ]),
            StateBuilder.withCreatures(1, 'basic-creature'),
        ), cardRepository);

        expect(abilityActions(state, cardRepository)).to.deep.equal([]);
    });

    it('generates only ability actions the engine accepts, and using one from the bench applies it once', () => {
        const cardRepository = repository();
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
