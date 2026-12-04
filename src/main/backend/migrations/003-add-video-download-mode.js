import { DataTypes } from 'sequelize'

export async function up({ context: queryInterface }) {
  const table = await queryInterface.describeTable('download_jobs')
  if (!table.video_download_mode) {
    await queryInterface.addColumn('download_jobs', 'video_download_mode', {
      type: DataTypes.STRING(10),
      allowNull: true
    })
  }
}

export async function down({ context: queryInterface }) {
  await queryInterface.removeColumn('download_jobs', 'video_download_mode')
}
