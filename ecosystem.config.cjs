// pm2 进程定义。ECS 上与 tomato-server 并存，互不影响。
// 用法：pm2 startOrRestart ecosystem.config.cjs --update-env
module.exports = {
  apps: [
    {
      name: 'study-pad-server',
      script: 'dist/main.js',
      cwd: __dirname,
      // 单实例：连接池上限 10，实例数翻倍会同比放大数据库连接压力。
      instances: 1,
      exec_mode: 'fork',
      // 代码改动后需要 --update-env 才会重读 .env 变更。
      watch: false,
      max_memory_restart: '320M',
      // 优雅停机：main.ts 里已 enableShutdownHooks，等待连接池收尾。
      kill_timeout: 8000,
      restart_delay: 3000,
      exp_backoff_restart_delay: 200,
      time: true,
      merge_logs: true,
      error_file: 'logs/error.log',
      out_file: 'logs/out.log',
      env: {
        NODE_ENV: 'production',
        // 其余配置一律来自项目根目录 .env，不在这里放任何密钥。
      },
    },
  ],
};
