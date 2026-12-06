import { DataTypes } from 'sequelize'

export async function up({ context }) {
  if (!(await context.describeTable('download_jobs')).transfer_checkpoint) {
    await context.addColumn('download_jobs', 'transfer_checkpoint', {
      type: DataTypes.TEXT,
      allowNull: true
    })
  }
}

export async function down({ context }) {
  await context.removeColumn('download_jobs', 'transfer_checkpoint')
}
