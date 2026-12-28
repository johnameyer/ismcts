import type { CardRepository } from '@cards-ts/pocket-tcg/dist/repository/card-repository.js';
import type { HandlerData } from '@cards-ts/pocket-tcg/dist/game-handler.js';
import type { GameCard } from '@cards-ts/pocket-tcg/dist/controllers/card-types.js';
import type { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { ControllerState } from '@cards-ts/core';
import { getCurrentTemplateId } from '@cards-ts/pocket-tcg/dist/utils/field-card-utils.js';
import { FieldCard } from '@cards-ts/pocket-tcg/dist/controllers/field-controller.js';
import { isPendingCardSelection } from '@cards-ts/pocket-tcg/dist/effects/pending-selection-types.js';
import { Determinization } from '../../adapter-config.js';

/** A known deck list the opponent might be playing: card template ids with counts, and its energy types. */
export type MetaDeck = {
    readonly cards: Readonly<Record<string, number>>;
    readonly energyTypes?: readonly string[];
};

/**
 * Pocket-TCG specific implementation of Determinization.
 *
 * Our own hand is known, and our remaining deck is our deck list less every card of ours we can see. The
 * opponent's hand and deck are drawn from the known deck list (meta deck) that best matches the cards and
 * energy types they have shown; their real list is hidden and never read.
 */
export class PocketTCGDeterminization implements Determinization<Controllers> {
    private readonly metaDeckLists: { cards: string[], energyTypes?: readonly string[] }[];

    constructor(private cardRepository: CardRepository, metaDecks?: Readonly<Record<string, MetaDeck>>) {
        this.metaDeckLists = Object.values(metaDecks ?? {}).map(deck => ({ cards: expandCounts(deck.cards), energyTypes: deck.energyTypes }));
    }

    /**
     * Create a full, playable game state from Pocket-TCG HandlerData.
     * Infers opponent deck composition from visible cards.
     */
    public determinize(handlerData: HandlerData): ControllerState<Controllers> {
        const ourPlayerIndex = handlerData.players.position;

        // Determinize both deck and hand for each player
        // For ourselves: just shuffle our known cards (we know our hand)
        const ourCards = this.determinizeOurCards(handlerData, ourPlayerIndex);
        
        // For the opponent: determinize what's in their hand vs deck (we don't know their hand)
        const opponentIndex = 1 - ourPlayerIndex;
        const opponentCards = this.determinizeOpponentCards(handlerData, opponentIndex);
        
        const player0Cards = ourPlayerIndex === 0 ? ourCards : opponentCards;
        const player1Cards = ourPlayerIndex === 1 ? ourCards : opponentCards;
        this.restoreSelectableCards(handlerData, [ player0Cards, player1Cards ]);

        /*
         * Return new state with determinized decks and hands, preserving all other properties
         * CRITICAL: GameState.hand should be GameCard[][] (array for each player),
         * but HandlerData.hand is the current player's hand (single array).
         * We need to maintain the GameCard[][] structure for the full game state.
         */
        
        const handlerDataAsState = handlerData as unknown as ControllerState<Controllers>;

        const result = {
            ...handlerDataAsState,
            /*
             * GameStateController.getFor() returns undefined, so handlerData.state is always undefined.
             * If we pass undefined, initializeControllers falls back to initialState() = START_GAME,
             * which causes resume() to replay the setup phase mid-game (calling handleSetup, overwriting
             * the active card, and corrupting energy/effect maps).
             *
             * Using ACTIONLOOP_IF_NOT_CHECKPENDINGSELECTIONS matches the state after merge() has already
             * processed an action's effects, so resume() correctly handles post-action transitions
             * (knockouts, selecting new active, etc.) without re-running setup.
             */
            state: 'ACTIONLOOP_IF_NOT_CHECKPENDINGSELECTIONS' as unknown as ControllerState<Controllers>['state'],
            deck: [ player0Cards.deck, player1Cards.deck ],
            hand: [ player0Cards.hand, player1Cards.hand ],
            data: Array.isArray(handlerDataAsState.data) ? handlerDataAsState.data : [ handlerDataAsState.data ],
        } satisfies ControllerState<Controllers>;

        return result;
    }

    /**
     * Determinizes our cards (we know our hand, just shuffle remaining deck)
     */
    private determinizeOurCards(handlerData: HandlerData, playerIndex: number): { deck: GameCard[], hand: GameCard[] } {
        const handData = handlerData.hand;

        const currentHand = handData.hand;
        
        /*
         * We know exactly what's in our hand, including each card's real instanceId. Keep them: a pending
         * selection or a later response names hand cards by instanceId, so renaming them would leave the
         * game unable to find the chosen card.
         */
        const hand = currentHand.map(card => ({ ...card }));
        
        const targetDeckSize = handlerData.deck.sizes[playerIndex];
        // We know our own deck list: what's left in the deck is that list less every card of ours we can see.
        const ourList = handlerData.params.initialDecks?.[playerIndex] ?? [];
        let deckCardIds: string[];
        if (ourList.length > 0) {
            const visible = [ ...hand.map(card => card.templateId), ...this.getVisibleCards(handlerData, playerIndex) ];
            deckCardIds = fitToCount(this.shuffleArray(subtractCards(ourList, visible)), targetDeckSize, ourList);
        } else {
            // For deck, only count field + discard as "seen" (NOT our hand, since we know it)
            const seenCardsExcludingHand = this.getSeenCardsExcludingHand(handlerData, playerIndex);
            const remainingCards = this.inferRemainingCards(seenCardsExcludingHand);
            deckCardIds = this.buildCardIdsForCount(remainingCards, targetDeckSize, seenCardsExcludingHand);
        }
        
        const deck = deckCardIds.map((templateId, index) => this.createGameCard(templateId, `deck-${playerIndex}-${index}`),
        ).filter((card): card is GameCard => card !== null);
        
        return { hand, deck };
    }

    /**
     * Gets seen cards excluding hand (for calculating remaining deck cards)
     */
    private getSeenCardsExcludingHand(handlerData: HandlerData, playerIndex: number): string[] {
        const seenCards: string[] = [];
        
        // Add cards from field (creatures in play)
        const fieldCreatures = handlerData.field.creatures[playerIndex];
        fieldCreatures.forEach((card) => {
            seenCards.push(getCurrentTemplateId(card));
        });

        // Add cards from discard pile
        const discardPile = handlerData.discard[playerIndex];
        discardPile.forEach((card) => {
            if (card.templateId) {
                seenCards.push(card.templateId);
            }
        });

        return seenCards;
    }

    /**
     * Determinizes opponent cards (we don't know their hand contents, only count)
     */
    private determinizeOpponentCards(handlerData: HandlerData, playerIndex: number): { deck: GameCard[], hand: GameCard[] } {
        /*
         * We don't know the opponent's hand contents, but we do know public card counts.
         * Keep determinization aligned with public information from controllers.
         */
        const handSize = handlerData.hand.sizes[playerIndex];
        const deckSize = handlerData.deck.sizes[playerIndex];
        
        let shuffledCards: string[];
        if (this.metaDeckLists.length > 0) {
            // Recognise the archetype: draw the unseen cards from the known list that best fits what they've shown.
            const visible = this.getVisibleCards(handlerData, playerIndex);
            const list = this.pickMetaDeck(visible, handlerData.energy.availableTypes[playerIndex] ?? []);
            shuffledCards = fitToCount(this.shuffleArray(subtractCards(list, visible)), handSize + deckSize, list);
        } else {
            // Get all possible cards that could be in opponent's hand/deck
            const seenCards = this.getSeenCards(handlerData, playerIndex);

            // Try smart determinization based on energy attachments if we have seen creatures
            const smartCards = this.inferSmartOpponentCards(handlerData, playerIndex, seenCards);
            const possibleCards = smartCards.length > 0 ? smartCards : this.inferRemainingCards(seenCards);
            shuffledCards = this.buildCardIdsForCount(possibleCards, handSize + deckSize, seenCards);
        }
        
        // Split randomly between hand and deck based on known hand size
        const handCardIds = shuffledCards.slice(0, handSize);
        const deckCardIds = shuffledCards.slice(handSize, handSize + deckSize);
        
        const hand = handCardIds.map((templateId, index) => this.createGameCard(templateId, `hand-${playerIndex}-${index}`),
        ).filter((card): card is GameCard => card !== null);
        
        const deck = deckCardIds.map((templateId, index) => this.createGameCard(templateId, `deck-${playerIndex}-${index}`),
        ).filter((card): card is GameCard => card !== null);
        
        return { hand, deck };
    }

    /**
     * A pending card selection shows the chooser the cards it can pick, by instanceId, even when they sit in a
     * hidden zone: an opponent's revealed hand, or a deck being searched. Those cards are known, so put each
     * one back into its zone in place of a guessed card (one of the same template when there is one), keeping
     * the zone's size. Otherwise the selected instanceId would not exist in the determinized game.
     */
    private restoreSelectableCards(handlerData: HandlerData, cards: { deck: GameCard[], hand: GameCard[] }[]): void {
        const selection = handlerData.turnState.pendingSelection;
        if (!selection || !isPendingCardSelection(selection) || selection.location === 'discard') {
            return;
        }
        const zone = cards[selection.ownerId][selection.location];
        const known = new Set(selection.availableCards.map(card => card.instanceId));
        for (const card of selection.availableCards) {
            if (zone.some(existing => existing.instanceId === card.instanceId)) {
                continue;
            }
            const guesses = zone
                .map((existing, index) => ({ existing, index }))
                .filter(({ existing }) => !known.has(existing.instanceId));
            if (guesses.length === 0) {
                zone.push({ ...card });
                continue;
            }
            const replaced = guesses.find(({ existing }) => existing.templateId === card.templateId) ?? guesses[0];
            zone[replaced.index] = { ...card };
        }
    }

    /**
     * Creates a GameCard object from template ID, returns null if card doesn't exist
     */
    private createGameCard(templateId: string, instanceId: string): GameCard | null {
        try {
            // Determine correct card type from repository
            const { type } = this.cardRepository.getCard(templateId);
            
            return {
                instanceId,
                type: type as 'creature' | 'supporter' | 'item' | 'tool',
                templateId,
            } as GameCard;
        } catch (error) {
            // Card doesn't exist in repository, skip it
            console.warn(`[DETERMINIZATION] Skipping unknown card: ${templateId}`);
            return null;
        }
    }

    /**
     * Every card of a player's that anyone can see, as template ids: each card of every evolution stack on
     * their field, the tools attached there, their discard pile, and the stadium in play if it is theirs.
     */
    public getVisibleCards(handlerData: HandlerData, playerIndex: number): string[] {
        const field = handlerData.field.creatures[playerIndex];
        const fieldIds = new Set(field.map(card => card.fieldInstanceId));
        const visible = field.flatMap(card => card.evolutionStack.map(stage => stage.templateId));
        for (const [ fieldInstanceId, tool ] of Object.entries(handlerData.tools.attachedTools)) {
            if (fieldIds.has(fieldInstanceId)) {
                visible.push(tool.templateId);
            }
        }
        visible.push(...handlerData.discard[playerIndex].map(card => card.templateId));
        const stadium = handlerData.stadium.activeStadium;
        if (stadium?.owner === playerIndex) {
            visible.push(stadium.templateId);
        }
        return visible;
    }

    /**
     * The meta deck list that best explains the cards and energy types a player has shown, picking at random
     * between equally good fits so that determinizations spread over the plausible archetypes. A list scores a
     * point for each shown card it holds a copy of and loses one for each it can't account for; matching energy
     * types breaks ties between lists that fit the cards equally.
     */
    private pickMetaDeck(visible: string[], energyTypes: readonly string[]): string[] {
        const shown = countCards(visible);
        let best: string[][] = [];
        let bestScore = -Infinity;
        for (const deck of this.metaDeckLists) {
            const counts = countCards(deck.cards);
            let score = 0;
            for (const [ templateId, count ] of shown) {
                const held = Math.min(count, counts.get(templateId) ?? 0);
                score += held - (count - held);
            }
            if (energyTypes.length > 0 && deck.energyTypes && sameMembers(deck.energyTypes, energyTypes)) {
                score += 0.5;
            }
            if (score > bestScore) {
                bestScore = score;
                best = [ deck.cards ];
            } else if (score === bestScore) {
                best.push(deck.cards);
            }
        }
        return best[Math.floor(Math.random() * best.length)];
    }

    /**
     * Gets all cards seen for a player (played + discarded + in hand for ourselves)
     */
    public getSeenCards(handlerData: HandlerData, playerIndex: number): string[] {
        const seenCards: string[] = [];
        
        // Add cards from field (creatures in play)
        const fieldCreatures = handlerData.field.creatures[playerIndex];
        fieldCreatures.forEach(card => {
            seenCards.push(getCurrentTemplateId(card));
        });

        // Add cards from discard pile
        const discardPile = handlerData.discard[playerIndex];
        discardPile.forEach(card => {
            if (card.templateId) {
                seenCards.push(card.templateId);
            }
        });

        // Only add hand cards if this is our own player (handlerData.players.position)
        if (playerIndex === handlerData.players.position) {
            const currentHand = handlerData.hand.hand;
            const hand = currentHand as Array<{ templateId?: string }>;
            hand.forEach(card => {
                if (card.templateId) {
                    seenCards.push(card.templateId);
                }
            });
        }

        return seenCards;
    }

    /**
     * Infers what cards could still be in the deck
     */
    public inferRemainingCards(seenCards: string[]): string[] {
        // Without meta decks there is nothing to infer from with only a few observations.
        if (seenCards.length < 3) {
            return [];
        }
        return this.calculateRemainingFromSeen(seenCards);
        
    }

    /**
     * Calculates remaining cards based on 2-card deck limit
     */
    public calculateRemainingFromSeen(seenCards: string[]): string[] {
        const cardCounts = new Map<string, number>();
        
        // Count seen cards
        for (const cardId of seenCards) {
            cardCounts.set(cardId, (cardCounts.get(cardId) || 0) + 1);
        }
        
        // Standard deck has 2 of each card, infer remaining
        const remaining: string[] = [];
        for (const [ cardId, seenCount ] of Array.from(cardCounts)) {
            const remainingCount = Math.max(0, 2 - seenCount);
            for (let i = 0; i < remainingCount; i++) {
                remaining.push(cardId);
            }
        }
        
        return remaining;
    }

    /**
     * Shuffles array in place and returns it
     */
    public shuffleArray<T>(array: T[]): T[] {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [ array[i], array[j] ] = [ array[j], array[i] ];
        }
        return array;
    }

    private buildCardIdsForCount(seedCards: string[], targetCount: number, seenCards: string[]): string[] {
        if (targetCount <= 0) {
            return [];
        }

        const fallbackPool = this.getFallbackCardPool();
        const source = seedCards.length > 0 ? [ ...seedCards ] : [ ...seenCards ];
        if (source.length === 0) {
            source.push(...fallbackPool);
        }

        const result = [ ...source ];
        let fallbackIndex = 0;
        while (result.length < targetCount) {
            result.push(fallbackPool[fallbackIndex % fallbackPool.length]);
            fallbackIndex++;
        }

        return this.shuffleArray(result).slice(0, targetCount);
    }

    private getFallbackCardPool(): string[] {
        const pool = [
            ...this.cardRepository.getAllCreatureIds(),
            ...this.cardRepository.getAllSupporterIds(),
            ...this.cardRepository.getAllItemIds(),
            ...this.cardRepository.getAllToolIds(),
            ...this.cardRepository.getAllStadiumIds(),
        ];
        if (pool.length === 0) {
            throw new Error('Card repository has no cards for determinization');
        }
        return pool;
    }

    /**
     * Smart inference of opponent cards based on energy attachments and creature types
     * Selects 1-2 evolution chains and up to 2 creatures of matching energy types,
     * then fills with trainers/items
     */
    private inferSmartOpponentCards(handlerData: HandlerData, playerIndex: number, seenCards: string[]): string[] {
        const fieldCreatures = handlerData.field.creatures[playerIndex];

        // Need at least some visible creatures to make smart decisions
        if (fieldCreatures.length === 0) {
            return [];
        }
        
        const selectedCards: string[] = [];
        const usedCardIds = new Set<string>();
        
        // Extract energy types attached to opponent's creatures
        const energyTypes = this.getOpponentAttachedEnergyTypes(handlerData, playerIndex);
        
        // Select evolution chains
        const evolutionChains = this.selectEvolutionChains(fieldCreatures as unknown as FieldCard[], seenCards);
        for (const chainId of evolutionChains) {
            selectedCards.push(chainId);
            usedCardIds.add(chainId);
        }
        
        // Select creatures matching the energy types they're using
        for (const energyType of energyTypes) {
            const creaturesForType = this.selectCreaturesForEnergyType(energyType, seenCards, usedCardIds, fieldCreatures as unknown as FieldCard[], 2);
            selectedCards.push(...creaturesForType);
            creaturesForType.forEach(id => usedCardIds.add(id));
        }
        
        // Fill remaining deck with trainers, items, supporters
        const totalNeeded = 20; // Pocket TCG deck size
        if (selectedCards.length < totalNeeded) {
            const trainers = this.getAllTrainerItemCards(seenCards, usedCardIds);
            const remaining = totalNeeded - selectedCards.length;
            
            // Add trainers/items to fill the deck
            for (let i = 0; i < remaining && i < trainers.length; i++) {
                selectedCards.push(trainers[i]);
            }
        }
        
        // Apply 2-card deck limit
        return this.enforceCardLimits(selectedCards);
    }

    /**
     * Extracts energy types attached to opponent's creatures
     */
    private getOpponentAttachedEnergyTypes(handlerData: HandlerData, playerIndex: number): string[] {
        const energyTypes = new Set<string>();
        const fieldCreatures = handlerData.field.creatures[playerIndex];

        for (const fieldCard of fieldCreatures) {
            
            /*
             * TODO: Extract energy types from field card
             * This requires access to energy controller data which may not be in HandlerData
             * For now, we infer from creature types and use a heuristic
             */
        }
        
        return Array.from(energyTypes);
    }

    /**
     * Selects 1-2 evolution chains from visible creatures, prioritizing by HP + attack strength
     */
    private selectEvolutionChains(fieldCreatures: FieldCard[], seenCards: string[]): string[] {
        const selectedChains: string[] = [];
        const chainHeads = new Map<string, { score: number; templateId: string }>();
        
        // Score creatures by HP + total attack damage
        for (const creature of fieldCreatures) {
            const creatureId = getCurrentTemplateId(creature);
            try {
                const cardData = this.cardRepository.getCard(creatureId);
                
                // Only consider creature cards
                if (cardData.type !== 'creature' || !('maxHp' in cardData)) {
                    continue;
                }
                
                const creatureData = cardData;
                const hpScore = (creatureData as Record<string, unknown>).maxHp as number || 0;
                const attacks = (creatureData as Record<string, unknown>).attacks || [];
                let attackScore = 0;
                for (const attack of attacks as unknown[]) {
                    const damage = typeof (attack as Record<string, unknown>).damage === 'number' ? (attack as Record<string, unknown>).damage : 0;
                    attackScore += (damage as number);
                }
                
                const score = (hpScore) + attackScore;
                
                // Track this creature as a potential chain head
                const existingHead = chainHeads.get(creatureId);
                if (!chainHeads.has(creatureId) || (existingHead !== undefined && existingHead.score < score)) {
                    chainHeads.set(creatureId, { score, templateId: creatureId });
                }
            } catch (error) {
                // Skip if card not found
                continue;
            }
        }
        
        // Sort by score and pick top 1-2
        const sortedChains = Array.from(chainHeads.values()).sort((a, b) => b.score - a.score);
        
        // Randomize slightly: pick 1-2 chains with bias towards higher scores
        const chainCount = Math.random() < 0.5 ? 1 : 2;
        for (let i = 0; i < Math.min(chainCount, sortedChains.length); i++) {
            const chain = sortedChains[i];
            selectedChains.push(chain.templateId);
        }
        
        return selectedChains;
    }

    /**
     * Selects up to maxCount creatures matching a specific energy type
     */
    private selectCreaturesForEnergyType(
        energyType: string,
        seenCards: string[],
        usedIds: Set<string>,
        fieldCreatures: FieldCard[],
        maxCount: number,
    ): string[] {
        const selected: string[] = [];
        const candidates: { score: number; templateId: string }[] = [];
        
        // Get all creatures of this type by scanning all creatures for matching type
        // (getCreaturesOfType not available in CardRepository, so we scan all creatures)
        const creaturesOfType = new Set<string>();
        for (const creatureId of this.cardRepository.getAllCreatureIds()) {
            try {
                const creature = this.cardRepository.getCreature(creatureId);
                if ((creature as Record<string, unknown>).type === energyType) {
                    creaturesOfType.add(creatureId);
                }
            } catch {
                // Skip creatures that can't be loaded
            }
        }
        const seenCreaturesOfType = new Set(seenCards.filter(id => creaturesOfType.has(id)));
        
        // Get all available creatures of this type that aren't already selected
        for (const creatureId of seenCreaturesOfType) {
            if (usedIds.has(creatureId)) {
                continue; 
            }
            
            try {
                const cardData = this.cardRepository.getCreature(creatureId);
                const hpScore = cardData.maxHp || 0;
                 
                const attackScore = cardData.attacks.reduce((sum, attack) => {
                    const damage = typeof attack.damage === 'number' ? attack.damage : 0;
                    return sum + damage;
                }, 0);
                
                candidates.push({
                    score: hpScore + attackScore,
                    templateId: creatureId,
                });
            } catch (error) {
                // Skip if card not found
                continue;
            }
        }
        
        // Sort by score (descending) and take top maxCount
        candidates.sort((a, b) => b.score - a.score);
        for (let i = 0; i < Math.min(maxCount, candidates.length); i++) {
            selected.push(candidates[i].templateId);
        }
        
        return selected;
    }

    /**
     * Gets all trainer/item/supporter cards available, excluding those already used
     */
    private getAllTrainerItemCards(seenCards: string[], usedIds: Set<string>): string[] {
        const trainers: string[] = [];
        
        for (const cardId of new Set(seenCards)) {
            if (usedIds.has(cardId)) {
                continue; 
            }
            
            try {
                const cardData = this.cardRepository.getCard(cardId);
                if ([ 'item', 'supporter', 'tool' ].includes(cardData.type)) {
                    trainers.push(cardId);
                }
            } catch (error) {
                // Skip if card not found
                continue;
            }
        }
        
        return trainers;
    }

    /**
     * Enforces the 2-card deck limit for Pocket TCG
     */
    private enforceCardLimits(cards: string[]): string[] {
        const counts = new Map<string, number>();
        const result: string[] = [];
        
        for (const cardId of cards) {
            const current = counts.get(cardId) || 0;
            if (current < 2) {
                result.push(cardId);
                counts.set(cardId, current + 1);
            }
        }
        
        return result;
    }
}

function expandCounts(counts: Readonly<Record<string, number>>): string[] {
    return Object.entries(counts).flatMap(([ templateId, count ]) => Array<string>(count).fill(templateId));
}

function countCards(templateIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const templateId of templateIds) {
        counts.set(templateId, (counts.get(templateId) ?? 0) + 1);
    }
    return counts;
}

/** The cards of a list left once each removed card takes away one copy (removed cards not in the list are ignored). */
function subtractCards(list: readonly string[], removed: readonly string[]): string[] {
    const toRemove = countCards(removed);
    return list.filter(templateId => {
        const count = toRemove.get(templateId) ?? 0;
        if (count === 0) {
            return true;
        }
        toRemove.set(templateId, count - 1);
        return false;
    });
}

/**
 * Exactly count cards: the first count of cards, or all of them topped up from the list when there are too few
 * (the visible cards accounted for more copies than the list has, e.g. after a card was copied).
 */
function fitToCount(cards: string[], count: number, list: readonly string[]): string[] {
    const result = cards.slice(0, Math.max(0, count));
    for (let i = 0; result.length < count && list.length > 0; i++) {
        result.push(list[i % list.length]);
    }
    return result;
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every(item => b.includes(item));
}
