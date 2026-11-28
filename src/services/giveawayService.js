
export async function checkGiveaways(client) {
    try {
        if (!client.db) {
            logger.warn('Database not available for giveaway check');
            return;
        }

        const endedGiveaways = await getEndedGiveaways(client);

        if (endedGiveaways.length === 0) return;

        logger.info(`Processing ${endedGiveaways.length} ended giveaways`);

        for (const giveawayRecord of endedGiveaways) {
            try {
                const {
                    id: giveawayId,
                    guild_id: guildId,
                    message_id: messageId,
                    data: giveawayData
                } = giveawayRecord;

                const giveaway = typeof giveawayData === 'string'
                    ? JSON.parse(giveawayData)
                    : giveawayData;

                if (!giveaway || giveaway.ended || giveaway.isEnded) continue;

                const guild = client.guilds.cache.get(guildId);

                if (!guild) {
                    logger.debug(`Guild ${guildId} not found, skipping giveaway ${messageId}`);
                    continue;
                }

                const channel = await guild.channels.fetch(giveaway.channelId).catch(() => null);

                if (!channel) {
                    logger.debug(`Channel ${giveaway.channelId} not found for giveaway ${messageId}`);
                    continue;
                }

                const message = await channel.messages.fetch(messageId).catch(() => null);

                if (!message) {
                    logger.debug(`Message ${messageId} not found for giveaway`);
                    continue;
                }

                const participants = Array.isArray(giveaway.participants)
                    ? giveaway.participants
                    : [];

                const winners = selectWinners(
                    participants,
                    giveaway.winnerCount || 1
                );

                // Save the selected winners before sending messages.
                giveaway.guildId = guildId;
                giveaway.messageId = messageId;
                giveaway.ended = true;
                giveaway.isEnded = true;
                giveaway.winnerIds = winners;
                giveaway.endedAt = new Date().toISOString();

                const markedSuccess = await markGiveawayEnded(
                    client,
                    giveawayId,
                    giveaway
                );

                if (!markedSuccess) {
                    logger.error(`Could not save ended giveaway ${messageId}; skipping notifications.`);
                    continue;
                }

                // Send claim codes using the shared giveaway claim system.
                let claimResults = [];

                if (winners.length > 0) {
                    claimResults = await sendGiveawayWinnerCodes(
                        client,
                        guildId,
                        giveaway,
                        winners
                    );

                    logger.info(
                        `Automatic giveaway claim results: ${claimResults.join(' | ')}`
                    );
                }

                const winnerMentions = winners.length > 0
                    ? winners.map(id => `<@${id}>`).join(', ')
                    : 'No valid entries!';

                await message.edit({
                    content: '🎉 **GIVEAWAY ENDED** 🎉',
                    embeds: [createGiveawayEmbed(giveaway, 'ended', winners)],
                    components: [createGiveawayButtons(true)]
                });

                if (winners.length > 0) {
                    const winnerAnnouncement =
                        `🎉 Congratulations ${winnerMentions}! You won the **${giveaway.prize || 'giveaway'}**! Check your DMs for your claim code.`;

                    const winnerPingMsg = await channel.send({
                        content: winnerAnnouncement
                    });

                    giveaway.winnerPingMessageId = winnerPingMsg.id;

                    await markGiveawayEnded(client, giveawayId, giveaway);

                    try {
                        await logEvent({
                            client,
                            guildId,
                            eventType: EVENT_TYPES.GIVEAWAY_WINNER,
                            data: {
                                description: `Giveaway ended with ${winners.length} winner(s)`,
                                channelId: channel.id,
                                fields: [
                                    {
                                        name: '🎁 Prize',
                                        value: giveaway.prize || 'Mystery Prize!',
                                        inline: true
                                    },
                                    {
                                        name: '🏆 Winners',
                                        value: winners.map(id => `<@${id}>`).join(', '),
                                        inline: false
                                    },
                                    {
                                        name: '👥 Entries',
                                        value: participants.length.toString(),
                                        inline: true
                                    },
                                    ...(claimResults.length > 0 ? [{
                                        name: '📩 Claim Code DMs',
                                        value: claimResults.map(result => `• ${result}`).join('\n').slice(0, 1024),
                                        inline: false
                                    }] : [])
                                ]
                            }
                        });
                    } catch (error) {
                        logger.debug('Error logging giveaway winner:', error);
                    }
                } else {
                    await channel.send({
                        content: `The giveaway for **${giveaway.prize || 'Mystery Prize!'}** has ended with no valid entries.`
                    });
                }

                logger.info(`Ended giveaway ${messageId} in guild ${guildId}`);

            } catch (error) {
                logger.error('Error processing giveaway:', error);
            }
        }
    } catch (error) {
        logger.error('Error checking giveaways:', error);
    }
}
