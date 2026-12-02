
const axios = require('axios');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const keyManager = require('../utils/AIKeyManager');
const AIUsageLog = require('../models/AIUsageLog');

class AIRouter {
    constructor() {
        this.fallbackModel = 'gpt-4o-mini';
        this.geminiModel = 'gemini-3.8-flash';
        this.maxOpenAILimit = 10;
    }

    async generateText(prompt, metadata = {}, options = {}) {
        const { userId, isPremiumUser } = metadata;
        const errors = [];

        // 1. Try OpenRouter
        try {
            return await this._tryOpenRouter(prompt, metadata, options);
        } catch (error) {
            console.warn('[AIRouter] OpenRouter failed:', error.message);
            errors.push(`OpenRouter: ${error.message}`);
        }

        // 2. Try OpenAI if allowed
        let canUseOpenAI = false;

        try {
            canUseOpenAI = await this._canUseOpenAI(
                userId,
                isPremiumUser
            );
        } catch (error) {
            console.warn('[AIRouter] OpenAI eligibility check failed:', error.message);
        }

        if (canUseOpenAI) {
            try {
                return await this._tryOpenAI(prompt, metadata, options);
            } catch (error) {
                console.warn('[AIRouter] OpenAI failed:', error.message);
                errors.push(`OpenAI: ${error.message}`);
            }
        }

        // 3. Try Gemini
        try {
            return await this._tryGemini(prompt, metadata, options);
        } catch (error) {
            console.error('[AIRouter] Gemini failed:', error.message);
            errors.push(`Gemini: ${error.message}`);
        }

        // Log diagnostic details on the backend only.
        console.error('[AIRouter] All providers failed:', errors);

        throw new Error(
            'AI service temporarily unavailable. Check backend logs for provider errors.'
        );
    }

    async _tryOpenRouter(prompt, metadata, options = {}) {
        const systemPrompt =
            metadata.systemPrompt || 'You are a helpful assistant.';

        let attempts = 0;
        const maxAttempts = 3;

        while (attempts < maxAttempts) {
            const apiKey = keyManager.getOpenRouterKey();

            if (!apiKey) {
                throw new Error('No active OpenRouter API keys configured.');
            }

            try {
                const response = await axios.post(
                    'https://openrouter.ai/api/v1/chat/completions',
                    {
                        model: options.model || 'openai/gpt-4o-mini',
                        messages: [
                            { role: 'system', content: systemPrompt },
                            { role: 'user', content: prompt }
                        ],
                        temperature: options.temperature ?? 0.7,
                        max_tokens: options.max_tokens ?? 4096,
                        ...(options.response_format && {
                            response_format: options.response_format
                        })
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${apiKey}`,
                            'HTTP-Referer': 'https://interview-ai.app',
                            'X-Title': 'Interview AI',
                            'Content-Type': 'application/json'
                        },
                        timeout: 60000
                    }
                );

                const text = response.data?.choices?.[0]?.message?.content;

                if (typeof text !== 'string' || !text.trim()) {
                    throw new Error('OpenRouter returned an empty response.');
                }

                await this._logUsage(metadata.userId, 'openrouter', 'success');
                return text;
            } catch (error) {
                attempts++;
                keyManager.reportFailure(apiKey, error);

                const detail =
                    error.response?.data?.error?.message ||
                    error.message;

                console.warn(
                    `[AIRouter] OpenRouter attempt ${attempts} failed:`,
                    detail
                );

                if (attempts >= maxAttempts) {
                    throw new Error(detail);
                }
            }
        }

        throw new Error('All OpenRouter attempts failed.');
    }

    async _tryOpenAI(prompt, metadata, options = {}) {
        const apiKey = keyManager.getOpenAIKey();

        if (!apiKey) {
            throw new Error('OPENAI_API_KEY is not configured.');
        }

        const response = await axios.post(
            'https://api.openai.com/v1/chat/completions',
            {
                model: options.model || this.fallbackModel,
                messages: [
                    {
                        role: 'system',
                        content: metadata.systemPrompt || 'You are a helpful assistant.'
                    },
                    { role: 'user', content: prompt }
                ],
                temperature: options.temperature ?? 0.7,
                max_tokens: options.max_tokens ?? 4096,
                ...(options.response_format && {
                    response_format: options.response_format
                })
            },
            {
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                timeout: 60000
            }
        );

        const text = response.data?.choices?.[0]?.message?.content;

        if (typeof text !== 'string' || !text.trim()) {
            throw new Error('OpenAI returned an empty response.');
        }

        await this._logUsage(metadata.userId, 'openai', 'success');
        return text;
    }

    async _tryGemini(prompt, metadata, options = {}) {
        const apiKey = keyManager.getGeminiKey();

        if (!apiKey) {
            throw new Error(
                'No active Gemini keys found. Check GEMINI_API_KEY or GOOGLE_AI_API_KEY.'
            );
        }

        // Do not pass OpenAI/OpenRouter model names to Gemini.
        const requestedModel = options.model;
        const modelName =
            typeof requestedModel === 'string' &&
            requestedModel.startsWith('gemini-')
                ? requestedModel
                : this.geminiModel;

        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
            model: modelName,
            systemInstruction: metadata.systemPrompt || undefined,
            generationConfig: {
                temperature: options.temperature ?? 0.7,
                maxOutputTokens: options.max_tokens ?? 4096,
                ...(options.response_format?.type === 'json_object' && {
                    responseMimeType: 'application/json'
                })
            }
        });

        try {
            const result = await model.generateContent(prompt);
            const text = result.response.text();

            if (!text || !text.trim()) {
                throw new Error('Gemini returned an empty response.');
            }

            await this._logUsage(metadata.userId, 'gemini', 'success');
            return text;
        } catch (error) {
            const detail =
                error.response?.data?.error?.message ||
                error.message;

            throw new Error(`Model ${modelName}: ${detail}`);
        }
    }

    async _canUseOpenAI(userId, isPremiumUser) {
        if (!userId) return false;
        if (isPremiumUser) return true;

        const date = new Date().toISOString().split('T')[0];

        try {
            const log = await AIUsageLog.findOne({ userId, date });

            if (!log) return true;

            return (log.openaiCount || 0) < this.maxOpenAILimit;
        } catch (error) {
            console.error('[AIRouter] Error checking OpenAI limits:', error.message);
            return false;
        }
    }

    async _logUsage(userId, provider, status) {
        if (!userId) return;

        const date = new Date().toISOString().split('T')[0];

        try {
            await AIUsageLog.findOneAndUpdate(
                { userId, date },
                {
                    $inc: {
                        openaiCount: provider === 'openai' ? 1 : 0,
                        openRouterCount: provider === 'openrouter' ? 1 : 0
                    },
                    $push: {
                        requests: {
                            provider,
                            status,
                            timestamp: new Date()
                        }
                    }
                },
                { upsert: true, new: true }
            );
        } catch (error) {
            // Usage logging must not break successful AI responses.
            console.error('[AIRouter] Failed to log AI usage:', error.message);
        }
    }
}

module.exports = new AIRouter();
