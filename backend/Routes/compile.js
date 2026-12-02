const express = require('express');
const router = express.Router();
const axios = require('axios');
const { checkFeatureEnabled } = require('../middlewares/featureAuth');

const PISTON_API = 'http://localhost:2000/api/v2/execute';

const languageMap = {
  62: {
    language: 'java',
    version: '15.0.2',
    fileName: 'Main.java'
  },

  71: {
    language: 'python',
    version: '3.12.0',
    fileName: 'main.py'
  },
63: {
    language: 'javascript',
    version: '20.11.1',
    fileName: 'main.js'
},

54: {
    language: 'c++',
    version: '10.2.0',
    fileName: 'main.cpp'
}
};

router.post(
  '/',
  checkFeatureEnabled('code_execution'),
  async (req, res) => {
    const {
      source_code,
      language_id,
      stdin = ''
    } = req.body;

    if (
      typeof source_code !== 'string' ||
      !source_code.trim()
    ) {
      return res.status(400).json({
        message: 'source_code must be a non-empty string'
      });
    }

    const runtime = languageMap[Number(language_id)];

    if (!runtime) {
      return res.status(400).json({
        message: `Unsupported language_id: ${language_id}`
      });
    }

    if (typeof stdin !== 'string') {
      return res.status(400).json({
        message: 'stdin must be a string'
      });
    }

    console.log(
      `Executing ${runtime.language} ${runtime.version}. Code length: ${source_code.length}`
    );

    try {
      const response = await axios.post(
        PISTON_API,
        {
          language: runtime.language,
          version: runtime.version,

          files: [
            {
              name: runtime.fileName,
              content: source_code
            }
          ],

          stdin,

          compile_timeout: 3000,
          run_timeout: 3000,
        },
        {
          timeout: 10000,

          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      const result = response.data || {};

      const compile = result.compile || {};
      const run = result.run || {};

      const compilationFailed =
        compile.code !== undefined &&
        compile.code !== 0;

      const executionFailed =
        !compilationFailed &&
        (run.code !== 0 || run.signal);

      let statusId = 3;
      let statusDescription = 'Accepted';

      if (compilationFailed) {
        statusId = 6;
        statusDescription = 'Compilation Error';
      } else if (executionFailed) {
        statusId = 11;
        statusDescription = 'Runtime Error';
      }

      return res.json({
        stdout: run.stdout || '',
        stderr: run.stderr || '',

        compile_output:
          compile.stderr ||
          compile.output ||
          '',

        output:
          run.output ||
          '',

        status: {
          id: statusId,
          description: statusDescription
        },

        time:
          run.cpu_time != null
            ? String(run.cpu_time)
            : null,

        memory:
          run.memory != null
            ? run.memory
            : null
      });

    } catch (error) {
      console.error(
        'Piston execution error:',
        error.response?.data ||
        error.message
      );

      if (error.code === 'ECONNABORTED') {
        return res.status(504).json({
          code: 'EXECUTION_TIMEOUT',
          message: 'The execution service timed out.'
        });
      }

      if (
        error.code === 'ECONNREFUSED' ||
        error.code === 'ENOTFOUND' ||
        error.code === 'ECONNRESET'
      ) {
        return res.status(503).json({
          code: 'CODE_EXECUTION_NETWORK_ERROR',
          message:
            'Unable to connect to the Piston execution service.'
        });
      }

      return res.status(502).json({
        code: 'CODE_EXECUTION_ERROR',
        message:
          error.response?.data?.message ||
          'Failed to execute code. Please try again.'
      });
    }
  }
);

module.exports = router;